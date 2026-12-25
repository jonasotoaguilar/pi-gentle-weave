// The chained-PR tool as its own extension entry (package.json `pi.extensions`).
//
// One model-facing tool, `pr_publish`, drives the chained-PR core under `lib/chained-pr/`:
// it publishes a single PR (`single-pr`, one commit) or splits a source branch's
// conventional commits into layer branches, publishes the chain with `gh stack` when
// available or plain `gh` otherwise, and writes per-layer PR bodies. It only publishes:
// later fixes on a published PR are plain commits pushed with `git`/`gh`, per the
// `pr-strategy` skill. The `/pr-strategy` mode is surfaced to the agent by a
// `tool_result` hook that appends a `mode active: <mode>` line to the read of the
// pr-strategy skill, and enforced by the tool before any mutation. A `context_with_system`
// hook delivers the commit-format prompt (`assets/prompt/commit-message.md`) as one hidden
// custom message at the end of the first request of each session, so it lands last regardless
// of extension load order and no system prompt is mutated.
import { isAbsolute, resolve } from "node:path";
import type {
  PiContext,
  PiContextWithSystemEvent,
  PiContextWithSystemResult,
  PiSessionStartEvent,
  PiToolCallEvent,
  PiToolCallResult,
  PiToolDefinition,
  PiToolExecutionResult,
  PiToolResultEvent,
  PiToolResultResult,
  PiTurnEndEvent,
} from "../lib/api.ts";
import {
  bashGuardBlockReason,
  CHAIN_BODY_SHAPE_ERROR,
  type ChainCandidacy,
  type ChainOutcome,
  type ChainRunner,
  type ChainStrategy,
  type CheckInput,
  defaultChainRunner,
  formatChainOutcome,
  getPrStrategyMode,
  isChainCandidate,
  isGhStackAvailable,
  normalizeChainBody,
  type PrStrategyMode,
  prStrategyModeLine,
  publishChain,
  repoChecklistLine,
  strategyRefusalForMode,
  validatePublishWorkspace,
} from "../lib/chained-pr/index.ts";
import { oddChildSession } from "../lib/extension-support/context.ts";
import { requireGentlePi, warnMissingGentlePi } from "../lib/gentle-pi-requirement.ts";
import { LOCK_FILE_BASENAMES, parseCommitNumstat } from "../lib/git/commit-size.ts";
import {
  COMMIT_MESSAGE_MARKER_TYPE,
  COMMIT_MESSAGE_REMINDER_TYPE,
  type CommitMessageReminder,
  createCommitMessageReminder,
  hasCommitMessageMarker,
  hasCommitMessageReminder,
  loadCommitMessagePrompt,
  placeCommitMessageReminders,
} from "../lib/prompt/commit-message.ts";

export const PR_PUBLISH_TOOL = "pr_publish";

const STRATEGIES = ["stacked-to-main", "feature-branch-chain", "single-pr"] as const;

export const GH_STACK_MISSING_WARNING =
  "gh stack was not detected: pr_publish will publish chains with plain gh. Install it for stack features with: gh extension install github/gh-stack";

/** Minimal host surface this extension needs; a host without `registerTool` stays silent. */
export interface PrPublishHost {
  registerTool?: (definition: PiToolDefinition) => void;
  /** Optional event hooks: the commit-format prompt, bash guards and missing-gh-stack notice. */
  on?: PrPublishHostOn;
  /**
   * Persist a hidden custom message without starting a turn. Optional: when
   * unavailable (or when it throws) the commit-format reminder still trails
   * the current request and simply is not saved.
   */
  sendMessage?: (
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean },
  ) => void;
  /**
   * Persist a session marker entry so a recreated extension resuming the
   * same session never delivers a second reminder. Optional and fail-open.
   */
  appendEntry?: (type: string, data?: unknown) => unknown;
}

/**
 * Event hooks consumed by this extension: `context_with_system` (commit-format
 * reminder), `turn_end` (pending reminder reset), `tool_call` (bash guards),
 * `tool_result` (pr-strategy mode line) and `session_start` (per-session reset
 * and missing-gh-stack notice).
 */
export interface PrPublishHostOn {
  (
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: PiContext,
    ) => Promise<PiToolCallResult | undefined> | PiToolCallResult | undefined,
  ): unknown;
  (
    event: "session_start",
    handler: (event: PiSessionStartEvent, ctx: PiContext) => Promise<void> | void,
  ): unknown;
  (
    event: "context_with_system",
    handler: (
      event: PiContextWithSystemEvent,
      ctx: PiContext,
    ) => Promise<PiContextWithSystemResult | undefined> | PiContextWithSystemResult | undefined,
  ): unknown;
  (
    event: "turn_end",
    handler: (event: PiTurnEndEvent, ctx: PiContext) => Promise<void> | void,
  ): unknown;
  (
    event: "tool_result",
    handler: (
      event: PiToolResultEvent,
      ctx: PiContext,
    ) => Promise<PiToolResultResult | undefined> | PiToolResultResult | undefined,
  ): unknown;
}

/**
 * The `context_with_system` handler state: the reminder created for the
 * current turn, reused on a retry of the same request, cleared at
 * `turn_end` and on `session_start`. `undefined` until the first request of
 * a session creates it.
 */
export type CommitMessageReminderState = {
  pending: CommitMessageReminder | undefined;
  /** Whether this session already delivered its reminder (unique per session). */
  sent: boolean;
};

/**
 * Deliver the commit-format prompt as one hidden custom message appended
 * to `event.messages`: `context_with_system` fires after every
 * `before_agent_start` handler (forced prompt projection runs later but
 * only replaces system messages, so the custom reminder stays in place).
 * A later `context_with_system` handler in load order can still append
 * after it; the input list and every system prompt stay untouched. A
 * reminder already in the transcript (placed back after its recorded
 * predecessor) suppresses duplicates, making it unique per session. The
 * first request also saves it via `sendMessage` so Pi persists it; an
 * unavailable or throwing host, or an unreadable asset, fails open
 * without throwing.
 */
export function commitMessageReminderHook(
  state: CommitMessageReminderState,
  host: Pick<PrPublishHost, "sendMessage" | "appendEntry">,
  event: PiContextWithSystemEvent,
  context?: PiContext,
): PiContextWithSystemResult | undefined {
  try {
    if (!Array.isArray(event?.messages)) return undefined;
    const placed = placeCommitMessageReminders(event.messages);
    const messages = placed ?? event.messages;
    let entries: readonly unknown[] = [];
    try {
      entries = context?.sessionManager?.getEntries?.() ?? [];
    } catch {
      entries = [];
    }
    if (hasCommitMessageReminder(messages)) {
      state.sent = true;
      state.pending = undefined;
      return placed === undefined ? undefined : { messages };
    }
    if (state.pending !== undefined) {
      return { messages: [...messages, { ...state.pending }] };
    }
    if (hasCommitMessageMarker(entries) || state.sent) {
      state.sent = true;
      state.pending = undefined;
      return placed === undefined ? undefined : { messages };
    }
    const prompt = loadCommitMessagePrompt();
    if (prompt === null) return placed === undefined ? undefined : { messages };
    const reminder = createCommitMessageReminder(prompt, messages.at(-1));
    state.pending = reminder;
    state.sent = true;
    try {
      host.appendEntry?.(COMMIT_MESSAGE_MARKER_TYPE, { at: reminder.timestamp });
    } catch {
      // The in-memory sent flag and persisted message below still apply.
    }
    try {
      host.sendMessage?.(
        {
          customType: COMMIT_MESSAGE_REMINDER_TYPE,
          content: prompt,
          display: false,
          details: reminder.details,
        },
        { triggerTurn: false },
      );
    } catch {
      // The trailing copy below still serves this request.
    }
    return { messages: [...messages, { ...reminder }] };
  } catch {
    return undefined;
  }
}

/**
 * Always-active bash guards for tool calls: every `git commit` must
 * conform (conventional subject, both body sections, `Risk:` trailer)
 * and every `gh pr create` must carry a conventional `--title`/`-t`
 * (see `lib/chained-pr/commit-guard.ts`). Applies to every session;
 * never throws, and never affects `pr_publish` tool publishing.
 */
export function prPublishCommitGuard(
  event: PiToolCallEvent,
  ctx: PiContext,
): PiToolCallResult | undefined {
  try {
    if (event?.toolName !== "bash") return undefined;
    const input =
      event.input !== null && typeof event.input === "object" && !Array.isArray(event.input)
        ? (event.input as Record<string, unknown>)
        : {};
    const command = input.command;
    if (typeof command !== "string" || command.trim().length === 0) return undefined;
    const cwd =
      typeof ctx?.cwd === "string" && ctx.cwd.length > 0
        ? ctx.cwd
        : typeof input.cwd === "string" && input.cwd.length > 0
          ? input.cwd
          : process.cwd();
    const reason = bashGuardBlockReason(command, cwd);
    if (reason === null) return undefined;
    return { block: true, reason };
  } catch {
    return undefined;
  }
}

/** Whether a `read` tool input path names the `pr-strategy` skill file (`.../pr-strategy/SKILL.md`). */
export function isPrStrategySkillReadPath(rawPath: string, cwd: string): boolean {
  const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
  const parts = resolved.split(/[\\/]/);
  const file = parts.pop();
  const dir = parts.pop();
  return file === "SKILL.md" && dir === "pr-strategy";
}

/**
 * Appends the live `mode active: <mode>` line and the repo template's
 * `checks` line (exact checklist items, or the pass `[]` note) to the
 * model-visible result of reading the pr-strategy skill, so the agent sees
 * both when it loads the skill without any per-turn system prompt mutation.
 * Never throws and never touches any other tool result.
 */
export function prStrategySkillModeHook(
  event: PiToolResultEvent,
  ctx: PiContext,
): PiToolResultResult | undefined {
  try {
    if (event?.toolName !== "read" || event.isError) return undefined;
    const input =
      event.input !== null && typeof event.input === "object" && !Array.isArray(event.input)
        ? (event.input as Record<string, unknown>)
        : {};
    const rawPath = typeof input.path === "string" ? input.path.trim() : "";
    if (rawPath.length === 0) return undefined;
    const cwd = typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
    if (!isPrStrategySkillReadPath(rawPath, cwd)) return undefined;
    if (!Array.isArray(event.content)) return undefined;
    const appended = [
      { type: "text" as const, text: prStrategyModeLine(getPrStrategyMode(cwd)) },
      { type: "text" as const, text: repoChecklistLine(cwd) },
    ];
    return { content: [...event.content, ...appended] };
  } catch {
    return undefined;
  }
}

export interface PrPublishToolDeps {
  /** Injectable process runner for tests; defaults to the real git/gh runner. */
  runner?: ChainRunner | undefined;
  /**
   * Explicit `gh stack` availability override for tests. When omitted the
   * extension consults {@link isGhStackAvailable}. The tool registers either
   * way: with `gh stack` chains publish with it, without it they publish with
   * plain `gh`, and the output reports the backend used.
   */
  ghStackAvailable?: boolean | undefined;
  /**
   * Repository used to read the active pr-strategy mode for the static tool
   * surface; defaults to the process cwd. Execution always re-reads the mode
   * from the call's own cwd.
   */
  cwd?: string | undefined;
  /** Explicit active mode for the static tool surface (tests); execution re-reads live. */
  mode?: PrStrategyMode | undefined;
}

function paramsObject(params: unknown): Record<string, unknown> {
  return params !== null && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

function invalid(message: string): never {
  throw new Error(`${PR_PUBLISH_TOOL}: ${message}`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${field} is required and must be a non-empty string`);
  }
  return value.trim();
}

/** Explicit strategy when provided; `undefined` when omitted (to be resolved from the active mode at execution). Malformed explicit values are refused. */
function optionalStrategy(value: unknown): ChainStrategy | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid("strategy is required and must be a non-empty string");
  }
  const strategy = (value as string).trim();
  if (!(STRATEGIES as readonly string[]).includes(strategy)) {
    invalid(`strategy must be one of: ${STRATEGIES.join(", ")}`);
  }
  return strategy as ChainStrategy;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${field} must be a non-empty string when provided`);
  }
  return value.trim();
}

function optionalChecks(value: unknown): CheckInput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    invalid("checks must be an array of { item, note? } objects when provided");
  }
  const checks: CheckInput[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry: unknown = value[i];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      invalid(`checks[${i}] must be an object with a non-empty item string`);
    }
    const rec = entry as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (key !== "item" && key !== "note") {
        invalid(`checks[${i}] has unsupported field "${key}"; only item and note are allowed`);
      }
    }
    if (typeof rec.item !== "string" || rec.item.trim().length === 0) {
      invalid(`checks[${i}].item is required and must be a non-empty string`);
    }
    if (rec.note !== undefined && rec.note !== null && typeof rec.note !== "string") {
      invalid(`checks[${i}].note must be a string when provided`);
    }
    checks.push({
      item: rec.item.trim(),
      ...(typeof rec.note === "string" && rec.note.trim().length > 0
        ? { note: rec.note.trim() }
        : {}),
    });
  }
  return checks;
}

function optionalChainBody(value: unknown): [string, string] | undefined {
  // An explicit `null` is a malformed body, validated like any other
  // non-pair value; only an absent body means "no chain body" (refused
  // for single-pr and feature-branch-chain, ignored for stacked-to-main).
  if (value === null) invalid(CHAIN_BODY_SHAPE_ERROR);
  if (value === undefined) return undefined;
  try {
    return normalizeChainBody(value);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "body is malformed");
  }
}

function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    invalid(`${field} must be a positive integer when provided`);
  }
  return value;
}

function outcomeResult(outcome: ChainOutcome): PiToolExecutionResult {
  return {
    content: [{ type: "text", text: formatChainOutcome(outcome) }],
    details: {
      ok: outcome.ok,
      action: outcome.action,
      strategy: outcome.strategy,
      mainPr: outcome.mainPr ?? null,
      prs: outcome.prs,
      backend: outcome.backend ?? null,
      code: outcome.code,
      recommendation: outcome.recommendation,
      draftFallback: outcome.draftFallback,
      warnings: outcome.warnings,
    },
  };
}

/**
 * Whether a numstat line names a lockfile excluded from candidacy. Reuses
 * the shared {@link LOCK_FILE_BASENAMES} list (and {@link parseCommitNumstat})
 * plus `Cargo.lock`, which that shared list does not carry.
 */
function isCandidacyLockfileLine(line: string): boolean {
  const parts = line.split("\t");
  if (parts.length < 3) return false;
  let path = parts.slice(2).join("\t").trim();
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
  const arrow = path.lastIndexOf(" => ");
  if (arrow >= 0) path = path.slice(arrow + 4);
  if (path.endsWith("}")) path = path.slice(0, -1);
  const slash = path.lastIndexOf("/");
  const basename = slash >= 0 ? path.slice(slash + 1) : path;
  return basename === "Cargo.lock" || LOCK_FILE_BASENAMES.has(basename);
}

/**
 * Chain candidacy for `branch` against `base` (or the repo default branch),
 * from the same diff stats preflight uses: commit count plus authored
 * changed lines via `git diff --numstat <base>...<branch>`, lockfiles
 * excluded ({@link parseCommitNumstat}). Read-only; `undefined` when the
 * facts cannot be resolved (preflight then reports its own error).
 */
async function chainCandidacy(
  runner: ChainRunner,
  cwd: string,
  branch: string,
  baseOverride: string | undefined,
): Promise<ChainCandidacy | undefined> {
  try {
    let base = baseOverride;
    if (!base) {
      const view = await runner.gh(
        ["repo", "view", "--json", "defaultBranchRef,nameWithOwner"],
        cwd,
      );
      if (view.code !== 0) return undefined;
      const parsed = JSON.parse(view.stdout) as {
        defaultBranchRef?: string | { name?: unknown } | unknown;
        defaultBranch?: unknown;
      } | null;
      const ref = parsed?.defaultBranchRef as string | { name?: unknown } | undefined;
      if (typeof ref === "string" && ref !== "") base = ref;
      else if (ref !== null && typeof ref === "object" && typeof ref.name === "string")
        base = ref.name;
      else if (typeof parsed?.defaultBranch === "string") base = parsed.defaultBranch;
      if (!base) return undefined;
    }
    const countRes = await runner.git(["rev-list", "--count", `${base}..${branch}`], cwd);
    if (countRes.code !== 0) return undefined;
    const commitCount = Number(countRes.stdout.trim());
    if (!Number.isInteger(commitCount) || commitCount < 0) return undefined;
    const stats = await runner.git(["diff", "--numstat", `${base}...${branch}`], cwd);
    if (stats.code !== 0) return undefined;
    const authoredLines = parseCommitNumstat(
      stats.stdout
        .split("\n")
        .filter((line) => !isCandidacyLockfileLine(line))
        .join("\n"),
    );
    return { candidate: isChainCandidate(commitCount, authoredLines), commitCount, authoredLines };
  } catch {
    return undefined;
  }
}

/** The tool definition `install` registers; kept separate so tests drive it without a host. */
export function prPublishToolDefinition(deps: PrPublishToolDeps = {}): PiToolDefinition {
  // S12 (round 6): the static surface carries no mode text and no decision
  // rule — the `tool_result` hook appends the live `mode active: <mode>` line
  // to the read of the pr-strategy skill (the only mode text emitted). The
  // skill documents the contract; execution resolves an omitted `strategy`
  // from the active mode itself, so no non-ask mode needs a model decision.
  return {
    name: PR_PUBLISH_TOOL,
    label: "Publish PR",
    exposure: "codemode",
    description:
      "Publish a single PR (strategy single-pr: the branch as one PR, body mandatory, body assembled from the repository PR template) or publish a chained/stacked PR chain from a branch of 2+ conventional commits: one layer branch per commit, per-layer bodies and the most specific repo type label. Chains publish with gh stack when it is installed on the system and with plain gh otherwise; the output reports the backend used (backend: gh stack or backend: gh). A branch is a chain candidate with more than 2 commits and more than 400 authored changed lines since base (lockfiles excluded); chain modes publish a candidate as a chain and anything else as single-pr. feature-branch-chain requires body (the whole chain's What and why / How it was tested for the tracker); stacked-to-main ignores body. Chain strategies refuse single-commit branches; non-conventional or merge commits are refused; gh stack exit 9 falls back to plain gh. " +
      "`strategy` is optional: when omitted, the tool resolves it from the active pr-strategy mode (single-pr mode to single-pr; a chain mode to its chain strategy for a proven candidate, else single-pr; ask mode to single-pr for a proven non-candidate and refuses a proven candidate until the caller chooses with the user; unknown candidacy fails closed before mutation). An explicit strategy that contradicts the active mode is refused. Reading the pr-strategy skill appends its live active-mode line; the skill states the same contract.",
    promptSnippet: `Publish a PR or PR chain (${PR_PUBLISH_TOOL})`,
    promptGuidelines: [
      `Use ${PR_PUBLISH_TOOL} from codemode (tools.${PR_PUBLISH_TOOL}) with branch (strategy optional: omit it and the active mode applies; in ask mode pass the chosen strategy for a candidate) to publish one PR (single-pr, body mandatory) or a chain from 2+ conventional commits in one call (feature-branch-chain body mandatory for the whole chain; stacked-to-main ignores body).`,
      "pr_publish only publishes; fixes on a published PR are plain commits pushed with git/gh (see the pr-strategy skill).",
      "The active pr-strategy mode decides the strategy; reading the pr-strategy skill appends its live active-mode line and documents the contract.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        branch: {
          type: "string",
          description:
            "Branch to publish; a chain strategy turns each commit since base into one layer branch.",
        },
        strategy: {
          type: "string",
          enum: [...STRATEGIES],
          description:
            "Optional: when omitted, the active pr-strategy mode applies (single-pr mode to single-pr; a chain mode to its chain strategy for a proven candidate, else single-pr; ask mode to single-pr for a proven non-candidate and requires a chosen strategy for a proven candidate; unknown candidacy fails closed). single-pr: publish the branch as one PR (body mandatory). stacked-to-main: layers land on the default branch; last PR carries the issue; body ignored. feature-branch-chain: draft tracker carries the issue and the whole-chain body; layers stack on it (body mandatory).",
        },
        workspace: {
          type: "string",
          description:
            "Path of the worktree where the branch lives; omit only when working in the primary checkout.",
        },
        issue: {
          type: "integer",
          minimum: 1,
          description: "Issue number linked with Closes #N only on the main PR.",
        },
        base: {
          type: "string",
          description:
            "Optional base branch override (e.g. gitflow dev); defaults to the verified default branch.",
        },
        body: {
          type: "array",
          minItems: 2,
          maxItems: 2,
          items: { type: "string" },
          description:
            "Mandatory for single-pr and feature-branch-chain, optional and ignored for stacked-to-main: exactly two non-empty strings [whatAndWhy, tested] — what changed and why, and how it was tested. For single-pr it is the whole PR's summary; for feature-branch-chain it is the whole chain's summary, written thinking about the total change, and becomes the tracker PR's What and why / How it was tested.",
        },
        checks: {
          type: "array",
          description:
            "Checklist items to mark on the main PR only. Mandatory on every call: pass only the items that passed by their exact text, or [] when none passed or the repository PR template has no checklist sections; when omitted, the refusal lists the exact available items. An unknown item fails listing the available ones.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["item"],
            properties: {
              item: {
                type: "string",
                description:
                  "Exact checklist item text to mark; the refusal lists the available items.",
              },
              note: {
                type: "string",
                description:
                  "Optional note appended after the item (e.g. for items ending in ':').",
              },
            },
          },
        },
      },
    },
    async execute(
      _toolCallId: string,
      params: unknown,
      _signal: unknown,
      _onUpdate: unknown,
      ctx: PiContext,
    ): Promise<PiToolExecutionResult> {
      const input = paramsObject(params);
      if (input.action !== undefined) {
        invalid(
          "action is not supported: pr_publish only publishes (pass branch; strategy is optional outside ask mode); fixes on a published PR are plain commits pushed with git/gh",
        );
      }
      try {
        const branch = requiredString(input.branch, "branch");
        const requestedStrategy = optionalStrategy(input.strategy);
        const workspace = optionalString(input.workspace, "workspace");
        const issue = optionalPositiveInteger(input.issue, "issue");
        const base = optionalString(input.base, "base");
        const checks = optionalChecks(input.checks);
        const body = optionalChainBody(input.body);
        const checkBodyFor = (resolved: ChainStrategy): void => {
          if (resolved === "single-pr" && body === undefined) {
            invalid(
              "body is mandatory for single-pr: pass exactly two non-empty strings [whatAndWhy, tested]",
            );
          }
          if (resolved === "feature-branch-chain" && body === undefined) {
            invalid(
              "body is mandatory for feature-branch-chain: pass exactly two non-empty strings [whatAndWhy, tested] for the whole chain (the tracker PR's What and why / How it was tested)",
            );
          }
        };
        // Explicit strategy keeps baseline error precedence: body rules run
        // before workspace and mode validation.
        if (requestedStrategy !== undefined) checkBodyFor(requestedStrategy);
        // S17: a provided workspace must be a worktree of the session
        // repository; candidacy and publishing then run from that path.
        // The mode lookup stays per repository (git common dir), so a
        // validated workspace and the session cwd share one mode.
        const runner = deps.runner ?? defaultChainRunner;
        const effectiveCwd =
          workspace === undefined
            ? ctx.cwd
            : await validatePublishWorkspace(runner, ctx.cwd, workspace);
        const mode = getPrStrategyMode(effectiveCwd);
        // An omitted strategy is resolved here, from the active mode, before
        // any git/gh mutation: `single-pr` mode always resolves `single-pr`;
        // a chain mode resolves its chain strategy for a proven candidate
        // and `single-pr` otherwise; `ask` resolves `single-pr` for a proven
        // non-candidate and refuses until the caller chooses with the user and
        // passes a strategy for a proven candidate. Unknown candidacy in any
        // mode that must resolve fails closed — never guess a strategy on
        // unproven facts. An explicit strategy keeps the mode/candidacy
        // enforcement below.
        let strategy: ChainStrategy;
        if (requestedStrategy === undefined) {
          if (mode === "single-pr") {
            strategy = "single-pr";
          } else {
            const candidacy = await chainCandidacy(runner, effectiveCwd, branch, base);
            if (candidacy === undefined) {
              invalid(
                `chain candidacy could not be determined for branch "${branch}" in mode active: ${mode}: ` +
                  `the candidate facts are unknown (commit count or authored-line diff could not be resolved), ` +
                  `so chain candidacy is unproven and an omitted strategy cannot be resolved safely. ` +
                  `Refusing on an unknown candidacy before any mutation: resolve the underlying git/gh error ` +
                  `and retry, or pass an explicit strategy.`,
              );
            }
            if (mode === "ask") {
              if (candidacy.candidate) {
                invalid(
                  `strategy is required in ask mode (mode active: ask) for a chain candidate: choose a strategy with the user and pass one of ` +
                    `${STRATEGIES.join(", ")} as the strategy parameter. ` +
                    `In ask mode pr_publish does not choose for the caller; nothing was published.`,
                );
              }
              strategy = "single-pr";
            } else {
              strategy = candidacy.candidate
                ? mode === "stacked-main"
                  ? "stacked-to-main"
                  : "feature-branch-chain"
                : "single-pr";
            }
          }
        } else {
          strategy = requestedStrategy;
        }
        // Body rules apply to the resolved strategy; omitted strategies check
        // after mode/candidacy resolution (unknown candidacy wins).
        if (requestedStrategy === undefined) checkBodyFor(strategy);
        // Mode enforcement for an explicit strategy runs before any git/gh
        // mutation: a contradicting strategy is refused here and nothing has
        // been touched yet. A chain strategy additionally requires a chain
        // candidate (>2 commits AND >400 authored changed lines, lockfiles
        // excluded): a non-candidate refuses in chain modes (pointing at
        // single-pr) and in ask mode (naming the candidate rule), still
        // before any mutation. A resolved strategy already carries its
        // mode/candidacy proof, so it needs no second refusal pass.
        if (requestedStrategy !== undefined) {
          const refusal = strategyRefusalForMode(mode, strategy);
          if (refusal !== null) invalid(refusal);
          if (strategy !== "single-pr") {
            const candidacy = await chainCandidacy(runner, effectiveCwd, branch, base);
            // S11 round 7: unknown candidacy fails closed — never publish a
            // chain on an unproven candidate (e.g. an ambiguous diff).
            if (candidacy === undefined) {
              invalid(
                `chain candidacy could not be determined for branch "${branch}": the candidate facts are unknown ` +
                  `(commit count or authored-line diff could not be resolved), so chain candidacy is unproven. ` +
                  `Refusing to publish strategy "${strategy}" on an unknown candidacy: a chain requires a proven ` +
                  `chain candidate (>2 commits AND >400 authored changed lines, lockfiles excluded). ` +
                  `Resolve the underlying git/gh error and retry, or use strategy "single-pr".`,
              );
            }
            const candidateRefusal = strategyRefusalForMode(mode, strategy, candidacy);
            if (candidateRefusal !== null) invalid(candidateRefusal);
          } else if (mode === "stacked-main" || mode === "feature-main") {
            // S11 round 8: a proven chain candidate submitted as single-pr in
            // a chain mode refuses naming the active mode, instead of the
            // one-commit error publish would later raise. Only a proven
            // candidate refuses: unknown candidacy and non-candidates keep
            // the single-pr path (publish still enforces its one-commit rule).
            const candidacy = await chainCandidacy(runner, effectiveCwd, branch, base);
            if (candidacy !== undefined) {
              const candidateRefusal = strategyRefusalForMode(mode, strategy, candidacy);
              if (candidateRefusal !== null) invalid(candidateRefusal);
            }
          }
        }
        return outcomeResult(
          await publishChain({
            cwd: ctx.cwd,
            branch,
            strategy,
            ...(issue === undefined ? {} : { issue }),
            ...(base === undefined ? {} : { base }),
            ...(checks === undefined ? {} : { checks }),
            ...(body === undefined ? {} : { body }),
            ...(workspace === undefined ? {} : { workspace }),
            ...(deps.ghStackAvailable === undefined
              ? {}
              : { ghStackAvailable: deps.ghStackAvailable }),
            ...(deps.runner === undefined ? {} : { runner: deps.runner }),
          }),
        );
      } catch (error) {
        if (error instanceof Error) invalid(error.message);
        throw error;
      }
    },
  };
}

export default function prPublishExtension(
  host: PrPublishHost | null | undefined,
  deps: PrPublishToolDeps = {},
): void {
  // gentle-pi is a hard requirement: without it the whole package stays off.
  if (!requireGentlePi({ host: host as never, argv: process.argv })) {
    warnMissingGentlePi(host);
    return;
  }
  // The tool and the guard register independently: a host offering only one
  // of them still gets that one, and a host rejecting a registration never
  // breaks the extension load (the other registration still stands). The
  // tool registers with or without `gh stack`: chains use it when present
  // and plain `gh` otherwise. The always-active commit description guard
  // and the commit-format reminder register regardless.
  let ghStackAvailable = false;
  try {
    ghStackAvailable = deps.ghStackAvailable ?? isGhStackAvailable();
  } catch {
    ghStackAvailable = false;
  }
  try {
    if (typeof host?.registerTool === "function") {
      host.registerTool(prPublishToolDefinition({ ...deps, ghStackAvailable }));
    }
  } catch {
    // A host that rejects a tool registration never breaks the extension load.
  }
  let warnedMissingGhStack = false;
  const commitReminderState: CommitMessageReminderState = { pending: undefined, sent: false };
  try {
    if (typeof host?.on === "function") {
      host.on("context_with_system", (event, ctx) =>
        commitMessageReminderHook(commitReminderState, host, event, ctx),
      );
      host.on("turn_end", () => {
        commitReminderState.pending = undefined;
      });
      host.on("tool_call", prPublishCommitGuard);
      // Live mode surface: the tool definition is static at
      // registration; the active mode travels with the read of the
      // pr-strategy skill, appended to its tool result (append-only, so the
      // cached prefix is never rewritten).
      host.on("tool_result", prStrategySkillModeHook);
      host.on("session_start", (event, ctx) => {
        // Per-session state resets here so a new session delivers its own
        // reminder; a resume keeps `sent` so a session that already received
        // the reminder never gets a second copy, and the persisted marker
        // suppresses duplicates when resuming in a fresh process.
        commitReminderState.pending = undefined;
        if (event?.reason !== "resume") commitReminderState.sent = false;
        if (ghStackAvailable) return;
        try {
          if (oddChildSession() || warnedMissingGhStack) return;
          warnedMissingGhStack = true;
          ctx?.ui?.notify?.(GH_STACK_MISSING_WARNING, "warning");
        } catch {
          // A warning that cannot be shown never breaks the session start.
        }
      });
    }
  } catch {
    // A host that rejects an event hook never breaks the extension load.
  }
}

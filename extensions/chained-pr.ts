// The chained-PR tool as its own extension entry (package.json `pi.extensions`).
//
// One model-facing tool, `chained_pr`, drives the chained-PR core under `lib/chained-pr/`:
// `build` splits a source branch's conventional commits into layer branches, builds and
// publishes the `gh stack` chain and writes per-layer PR bodies; `refresh` regenerates the
// PR bodies of the active chain after a layer fix or rebase. Merge and correction mechanics
// stay in the `chained-pr` skill with ordinary `gh stack` commands.
import type {
  PiContext,
  PiSessionStartEvent,
  PiToolCallEvent,
  PiToolCallResult,
  PiToolDefinition,
  PiToolExecutionResult,
} from "../lib/api.ts";
import {
  bashGuardBlockReason,
  type ChainOutcome,
  type ChainRunner,
  type ChainStrategy,
  type CheckInput,
  formatChainOutcome,
  isGhStackAvailable,
  normalizeChainBody,
  publishChain,
  refreshChain,
} from "../lib/chained-pr/index.ts";
import { oddChildSession } from "../lib/extension-support/context.ts";

export const CHAINED_PR_TOOL = "chained_pr";

const ACTIONS = ["build", "refresh"] as const;
const STRATEGIES = ["stacked-to-main", "feature-branch-chain"] as const;

export const GH_STACK_MISSING_WARNING =
  "gh stack was not detected: the chained_pr tool is unavailable. Install it with: gh extension install github/gh-stack";

/** Minimal host surface this extension needs; a host without `registerTool` stays silent. */
export interface ChainedPrHost {
  registerTool?: (definition: PiToolDefinition) => void;
  /** Optional event hooks: the bash commit/title guards and the missing-gh-stack notice. */
  on?: ChainedPrHostOn;
}

/** Event hooks consumed by this extension. */
export interface ChainedPrHostOn {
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
}

/**
 * Always-active bash guards for tool calls: every `git commit` must
 * conform (conventional subject, both body sections, `Risk:` trailer)
 * and every `gh pr create` must carry a conventional `--title`/`-t`
 * (see `lib/chained-pr/commit-guard.ts`). Applies to every session;
 * never throws, and never affects `chained_pr` tool publishing.
 */
export function chainedPrCommitGuard(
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

export interface ChainedPrToolDeps {
  /** Injectable process runner for tests; defaults to the real git/gh runner. */
  runner?: ChainRunner | undefined;
  /**
   * Explicit `gh stack` availability override for tests. When omitted the
   * extension consults {@link isGhStackAvailable}; when unavailable no
   * `chained_pr` tool is registered at all (S11).
   */
  ghStackAvailable?: boolean | undefined;
}

function paramsObject(params: unknown): Record<string, unknown> {
  return params !== null && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

function invalid(message: string): never {
  throw new Error(`${CHAINED_PR_TOOL}: ${message}`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${field} is required and must be a non-empty string`);
  }
  return value.trim();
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
  if (value === undefined || value === null) return undefined;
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
      code: outcome.code,
      recommendation: outcome.recommendation,
      draftFallback: outcome.draftFallback,
      warnings: outcome.warnings,
    },
  };
}

/** The tool definition `install` registers; kept separate so tests drive it without a host. */
export function chainedPrToolDefinition(deps: ChainedPrToolDeps = {}): PiToolDefinition {
  return {
    name: CHAINED_PR_TOOL,
    label: "Chained PR",
    exposure: "codemode",
    description:
      "Publish or refresh a chained/stacked PR chain from a branch of 2+ conventional commits: one layer branch per commit, gh stack chain, per-layer bodies and the most specific repo type label. Refuses single-commit branches and non-conventional or merge commits; exit 9 means the repository forbids stacks (use a single PR).",
    promptSnippet: `Publish or refresh a chained/stacked PR chain (${CHAINED_PR_TOOL})`,
    promptGuidelines: [
      `Use ${CHAINED_PR_TOOL} from codemode (tools.${CHAINED_PR_TOOL}) with branch + strategy to publish a chain from 2+ conventional commits in one call, or action "refresh" to regenerate layer PR bodies after a fix or rebase; for a single PR use plain gh pr create.`,
      `Ask the user for stacked-to-main vs feature-branch-chain before calling ${CHAINED_PR_TOOL} to build a chain; never choose the strategy yourself.`,
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: [...ACTIONS],
          description:
            'Defaults to "build": split the branch into layers and publish the chain. "refresh" regenerates the existing chain PR bodies.',
        },
        branch: {
          type: "string",
          description:
            "Branch whose conventional commits become layers (required for build; optional for refresh).",
        },
        strategy: {
          type: "string",
          enum: [...STRATEGIES],
          description:
            "stacked-to-main: layers land on the default branch; last PR carries the issue. feature-branch-chain: draft tracker carries the issue; layers stack on it. Required for build.",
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
            "Optional whole-chain body for feature-branch-chain only (build only): exactly two non-empty strings [whatAndWhy, tested] describing the whole chain, used as the tracker PR's What and why / How it was tested and recorded in the tracker anchor commit so refresh preserves it. Ignored for stacked-to-main.",
        },
        checks: {
          type: "array",
          description:
            "Checklist items from the repository PR template to mark on the main PR only (build only). Mandatory when the repo template has checklist sections: pass every item that passed (empty array when none passed); the build fails in preflight when omitted while checklist sections exist. Each item must match a checklist item in the repo template exactly; unlisted items stay unchecked. Omit only when the repo template has no checklist sections.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["item"],
            properties: {
              item: {
                type: "string",
                description: "Exact text of the repo template checklist item to mark.",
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
      const action = input.action === undefined ? "build" : input.action;
      if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
        invalid('action must be "build" or "refresh"');
      }
      try {
        if (action === "refresh") {
          if (
            input.strategy !== undefined ||
            input.issue !== undefined ||
            input.base !== undefined ||
            input.checks !== undefined ||
            input.body !== undefined
          ) {
            invalid(
              "refresh accepts only the optional branch field; strategy, issue, base, checks and body are build-only",
            );
          }
          const branch = optionalString(input.branch, "branch");
          return outcomeResult(
            await refreshChain({
              cwd: ctx.cwd,
              ...(branch === undefined ? {} : { branch }),
              ...(deps.runner === undefined ? {} : { runner: deps.runner }),
            }),
          );
        }
        const branch = requiredString(input.branch, "branch");
        const rawStrategy = requiredString(input.strategy, "strategy");
        if (!(STRATEGIES as readonly string[]).includes(rawStrategy)) {
          invalid(`strategy must be one of: ${STRATEGIES.join(", ")}`);
        }
        const strategy = rawStrategy as ChainStrategy;
        const issue = optionalPositiveInteger(input.issue, "issue");
        const base = optionalString(input.base, "base");
        const checks = optionalChecks(input.checks);
        const body = optionalChainBody(input.body);
        return outcomeResult(
          await publishChain({
            cwd: ctx.cwd,
            branch,
            strategy,
            ...(issue === undefined ? {} : { issue }),
            ...(base === undefined ? {} : { base }),
            ...(checks === undefined ? {} : { checks }),
            ...(body === undefined ? {} : { body }),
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

export default function chainedPrExtension(
  host: ChainedPrHost | null | undefined,
  deps: ChainedPrToolDeps = {},
): void {
  // The tool and the guard register independently: a host offering only one
  // of them still gets that one, and a host rejecting a registration never
  // breaks the extension load (the other registration still stands). Without
  // `gh stack` the tool never registers (S11), but the always-active commit
  // description guard below registers regardless of availability.
  let ghStackAvailable = false;
  try {
    ghStackAvailable = deps.ghStackAvailable ?? isGhStackAvailable();
  } catch {
    ghStackAvailable = false;
  }
  try {
    if (ghStackAvailable && typeof host?.registerTool === "function") {
      host.registerTool(chainedPrToolDefinition(deps));
    }
  } catch {
    // A host that rejects a tool registration never breaks the extension load.
  }
  let warnedMissingGhStack = false;
  try {
    if (typeof host?.on === "function") {
      host.on("tool_call", chainedPrCommitGuard);
      if (!ghStackAvailable) {
        host.on("session_start", (_event, ctx) => {
          try {
            if (oddChildSession() || warnedMissingGhStack) return;
            warnedMissingGhStack = true;
            ctx?.ui?.notify?.(GH_STACK_MISSING_WARNING, "warning");
          } catch {
            // A warning that cannot be shown never breaks the session start.
          }
        });
      }
    }
  } catch {
    // A host that rejects an event hook never breaks the extension load.
  }
}

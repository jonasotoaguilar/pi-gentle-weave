// The chained-PR tool as its own extension entry (package.json `pi.extensions`).
//
// One model-facing tool, `chained_pr`, drives the chained-PR core under `lib/chained-pr/`:
// `build` splits a source branch's conventional commits into layer branches, builds and
// publishes the `gh stack` chain and writes per-layer PR bodies; `refresh` regenerates the
// PR bodies of the active chain after a layer fix or rebase. Merge and correction mechanics
// stay in the `chained-pr` skill with ordinary `gh stack` commands.
import type { PiContext, PiToolDefinition, PiToolExecutionResult } from "../lib/api.ts";
import {
  type ChainOutcome,
  type ChainRunner,
  type ChainStrategy,
  formatChainOutcome,
  publishChain,
  refreshChain,
} from "../lib/chained-pr/index.ts";

export const CHAINED_PR_TOOL = "chained_pr";

const ACTIONS = ["build", "refresh"] as const;
const STRATEGIES = ["stacked-to-main", "feature-branch-chain"] as const;

/** Minimal host surface this extension needs; a host without `registerTool` stays silent. */
export interface ChainedPrHost {
  registerTool?: (definition: PiToolDefinition) => void;
}

export interface ChainedPrToolDeps {
  /** Injectable process runner for tests; defaults to the real git/gh runner. */
  runner?: ChainRunner | undefined;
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
      skippedLabels: outcome.skippedLabels,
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
            input.base !== undefined
          ) {
            invalid(
              "refresh accepts only the optional branch field; strategy, issue and base are build-only",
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
        return outcomeResult(
          await publishChain({
            cwd: ctx.cwd,
            branch,
            strategy,
            ...(issue === undefined ? {} : { issue }),
            ...(base === undefined ? {} : { base }),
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

export default function chainedPrExtension(host: ChainedPrHost | null | undefined): void {
  try {
    if (typeof host?.registerTool !== "function") return;
    host.registerTool(chainedPrToolDefinition());
  } catch {
    // A host that rejects a tool registration never breaks the extension load.
  }
}

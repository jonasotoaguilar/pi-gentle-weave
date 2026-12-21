/**
 * `comments_audit` tool definition: a codemode-only, advisory repo-wide comment
 * audit that writes `.pi/comments/audit.md` and returns only a short summary (totals,
 * top files, report path) so the agent reads the report selectively instead of flooding
 * its context. It never edits code, never blocks, and never throws: an escaping
 * path/out and any internal failure come back as short text. The audit is NOT
 * gated by `contentQuality.enabled`: the hooks toggle only silences
 * automatic edit/write feedback, so the audit runs with an active profile.
 * It IS gated by the package master switch (`piWorkspaces.enabled`): with
 * the package disabled it returns `{ ok: false, disabled: true }` and
 * writes nothing.
 */

import type { PiContext, PiToolDefinition, PiToolExecutionResult } from "../api.ts";
import { runFilesystemCommentAudit } from "./audit-fs.ts";
import {
  type ContentQualityProfile,
  defaultContentQualityConfig,
  resolveProfile,
} from "./policy/profile.ts";

export const COMMENTS_AUDIT_TOOL = "comments_audit";

export interface CommentsAuditToolDeps {
  /** The currently resolved profile, or `null` when none is available (audit falls back to active defaults). */
  profile(): ContentQualityProfile | null;
  /**
   * The package master switch (`piWorkspaces.enabled`); `false` disables the
   * audit entirely. When absent the audit assumes the package is enabled.
   */
  packageEnabled?: (() => boolean) | undefined;
}

function textResult(text: string, details?: unknown): PiToolExecutionResult {
  return {
    content: [{ type: "text", text }],
    ...(details === undefined ? {} : { details }),
  };
}

function paramsOf(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

function optionalString(
  input: Record<string, unknown>,
  key: string,
): { value?: string; error?: string } {
  const value = input[key];
  if (value === undefined) return {};
  if (typeof value !== "string")
    return { error: `${COMMENTS_AUDIT_TOOL} ${key} must be a string.` };
  return value === "" ? {} : { value };
}

/** The tool definition `install()` registers. Kept separate so tests drive it without the host. */
export function commentsAuditToolDefinition(deps: CommentsAuditToolDeps): PiToolDefinition {
  return {
    name: COMMENTS_AUDIT_TOOL,
    label: "Comments audit",
    description:
      "Repo-wide advisory audit of code comments and docstrings: scans every code file in the workspace (or under an optional path), writes a dated Markdown report stamped with the git commit, and returns only a short summary. Never edits code and never blocks.",
    exposure: "codemode",
    promptSnippet: `Audit every code comment in the repo into a report (${COMMENTS_AUDIT_TOOL})`,
    promptGuidelines: [
      `Use tools.${COMMENTS_AUDIT_TOOL} for a repo-wide comment-quality sweep; it returns a short summary plus a report path — read that report selectively (grep or read ranges) instead of expecting the full findings inline.`,
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: {
          type: "string",
          description:
            "Optional workspace-relative file or directory to audit instead of the whole workspace; must stay inside the workspace root.",
        },
        out: {
          type: "string",
          description:
            "Report path inside the workspace root (default .pi/comments/audit.md); paths outside the root are rejected.",
        },
        base: {
          type: "string",
          description:
            "Optional git ref (commit, branch, or tag); when set, audit only files changed relative to that ref (working tree plus untracked) and evaluate the edit-time hunk rules from the diff.",
        },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: PiContext) {
      try {
        const input = paramsOf(params);
        const path = optionalString(input, "path");
        if (path.error !== undefined) return textResult(path.error, { ok: false });
        const out = optionalString(input, "out");
        if (out.error !== undefined) return textResult(out.error, { ok: false });
        const base = optionalString(input, "base");
        if (base.error !== undefined) return textResult(base.error, { ok: false });

        // Package master switch: a disabled package writes no report. The
        // `contentQuality.enabled` hooks toggle alone never gates the audit.
        let packageEnabled = true;
        try {
          packageEnabled = deps.packageEnabled?.() !== false;
        } catch {
          packageEnabled = true;
        }
        if (!packageEnabled) {
          return textResult(
            `${COMMENTS_AUDIT_TOOL}: content quality is disabled; no audit was run and no report was written.`,
            { ok: false, disabled: true },
          );
        }

        let profile: ContentQualityProfile | null = null;
        try {
          profile = deps.profile();
        } catch {
          profile = null;
        }
        // Not gated by `contentQuality.enabled`: audit with the configured
        // rules/surfaces on an active profile; fall back to the active defaults
        // when no profile is available (a throwing provider).
        const auditProfile: ContentQualityProfile =
          profile !== null
            ? { ...profile, enabled: true }
            : resolveProfile({ ...defaultContentQualityConfig, enabled: true });

        const run = runFilesystemCommentAudit({
          root: ctx.cwd,
          profile: auditProfile,
          ...(path.value !== undefined ? { path: path.value } : {}),
          ...(out.value !== undefined ? { out: out.value } : {}),
          ...(base.value !== undefined ? { base: base.value } : {}),
        });
        return textResult(run.summary.text, {
          ok: true,
          reportPath: run.reportPath,
          totals: run.summary.totals,
          totalFindings: run.summary.totalFindings,
          filesScanned: run.summary.filesScanned,
          filesSkipped: run.summary.filesSkipped,
          densityWarnings: run.summary.densityWarnings,
          densityInfos: run.summary.densityInfos,
          topFiles: run.summary.topFiles,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`${COMMENTS_AUDIT_TOOL} failed: ${message}`, { ok: false });
      }
    },
  };
}

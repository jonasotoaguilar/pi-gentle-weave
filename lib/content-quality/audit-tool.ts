/**
 * `comments_audit` tool definition (T12): a codemode-only, advisory repo-wide comment
 * audit that writes `.pi/comments/audit.md` and returns only a short summary (totals,
 * top files, report path) so the agent reads the report selectively instead of flooding
 * its context. It never edits code, never blocks, and never throws: a disabled module,
 * an escaping path/out and any internal failure all come back as short text.
 */

import type { PiContext, PiToolDefinition, PiToolExecutionResult } from "../api.ts";
import { runFilesystemCommentAudit } from "./audit-fs.ts";
import type { ContentQualityProfile } from "./policy/profile.ts";

export const COMMENTS_AUDIT_TOOL = "comments_audit";

export interface CommentsAuditToolDeps {
  /** The currently resolved profile, or `null` when the package/module is disabled. */
  profile(): ContentQualityProfile | null;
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
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: PiContext) {
      try {
        const input = paramsOf(params);
        const path = optionalString(input, "path");
        if (path.error !== undefined) return textResult(path.error, { ok: false });
        const out = optionalString(input, "out");
        if (out.error !== undefined) return textResult(out.error, { ok: false });

        let profile: ContentQualityProfile | null = null;
        try {
          profile = deps.profile();
        } catch {
          profile = null;
        }
        if (profile === null || profile.enabled !== true) {
          return textResult(
            `${COMMENTS_AUDIT_TOOL}: content quality is disabled; no audit was run and no report was written.`,
            { ok: false, disabled: true },
          );
        }

        const run = runFilesystemCommentAudit({
          root: ctx.cwd,
          profile,
          ...(path.value !== undefined ? { path: path.value } : {}),
          ...(out.value !== undefined ? { out: out.value } : {}),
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

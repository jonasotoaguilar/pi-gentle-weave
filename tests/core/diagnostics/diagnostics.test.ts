/**
 * `/workspace-status` says what is wrong and what needs a decision, and nothing else: the writer
 * lease of the bound workspace, retained results waiting for a decision, operations that never
 * finished, and the reasons delegation or writes are unavailable. Configuration, the capability
 * matrix and paths the user did not ask about are not reported.
 */

import { describe, expect, it } from "vitest";
import type { DiscoveryResult } from "../../../lib/adapter/index.ts";
import { GENTLE_SHELL_RUN_TOOL } from "../../../lib/adapter/index.ts";
import { defaultConfig } from "../../../lib/config.ts";
import { collectDiagnostics, renderDiagnostics } from "../../../lib/diagnostics/index.ts";
import {
  diagnosticsDeps,
  fixtureAdapter,
  fixtureDelegation,
  fixtureJournalEntry,
  fixtureLease,
  fixtureRepository,
  fixtureSession,
  fixtureWorkspace,
} from "./helpers.ts";

const ALL_SUPPORTED: DiscoveryResult = {
  present: true,
  capabilities: {
    toolCallMutation: "supported",
    backgroundMode: "supported",
    nestedDelegation: "supported",
    continuation: "supported",
    batchLaunch: "supported",
    completionHook: "supported",
  },
  tools: [
    {
      name: GENTLE_SHELL_RUN_TOOL,
      parameters: ["agent", "task"],
      workspaceField: "workspace_root",
    },
  ],
  agents: {},
};

const PARTIAL: DiscoveryResult = {
  ...ALL_SUPPORTED,
  capabilities: {
    ...ALL_SUPPORTED.capabilities,
    nestedDelegation: "unsupported",
    completionHook: "unsupported",
  },
};

function healthy(overrides: Parameters<typeof diagnosticsDeps>[0] = {}) {
  return diagnosticsDeps({
    adapter: fixtureAdapter({ discovery: ALL_SUPPORTED }),
    repository: fixtureRepository(),
    session: fixtureSession(),
    workspaces: [fixtureWorkspace()],
    lease: fixtureLease(),
    ...overrides,
  });
}

describe("status report", () => {
  it("is two lines when everything is fine: the lease and no problems", () => {
    expect(renderDiagnostics(collectDiagnostics(healthy()))).toEqual([
      "writer lease: held by this session (generation 3)",
      "problems: none",
    ]);
  });

  it("names who holds the lease when it is not this session, and says when nobody does", () => {
    const other = collectDiagnostics(
      healthy({ lease: fixtureLease({ ownerSessionId: "sess-2", ownerPid: 99 }) }),
    );
    expect(renderDiagnostics(other)[0]).toBe("writer lease: held by session sess-2 (pid 99)");

    const none = collectDiagnostics(healthy({ lease: null }));
    expect(renderDiagnostics(none)[0]).toBe("writer lease: not held");
  });

  it("does not talk about a lease when the session is bound to no workspace", () => {
    const report = collectDiagnostics(
      healthy({ session: fixtureSession({ workspaceId: null }), lease: null }),
    );
    expect(renderDiagnostics(report).join("\n")).not.toContain("writer lease");
  });

  it("reports an unusable bound workspace as a problem and blocked writes", () => {
    const report = collectDiagnostics(
      healthy({
        workspaces: [fixtureWorkspace({ lifecycle: "archived" })],
        pathExists: (path) => path !== "/fixtures/feature",
      }),
    );
    expect(report.unavailable).toContainEqual({
      id: "workspace-writes",
      reason:
        "the workspace recorded for this conversation is unusable (the registry lifecycle is archived; its directory no longer exists); writes stay blocked until it is restored",
    });
    expect(renderDiagnostics(report)).toContain(
      "  workspace-writes: the workspace recorded for this conversation is unusable (the registry lifecycle is archived; its directory no longer exists); writes stay blocked until it is restored",
    );
  });

  it("lists only what is unsupported, with the reason, never the supported capabilities", () => {
    const lines = renderDiagnostics(
      collectDiagnostics(healthy({ adapter: fixtureAdapter({ discovery: PARTIAL }) })),
    );
    expect(lines).toContain("problems:");
    expect(lines.join("\n")).toContain(
      "capability:nestedDelegation: a delegated agent could launch an unisolated writer, so nested delegation is refused",
    );
    expect(lines.join("\n")).toContain("capability:completionHook");
    expect(lines.join("\n")).not.toContain("toolCallMutation");
    expect(lines.join("\n")).not.toContain("supported");
  });

  it("does not count a separate repository_root as a problem: it is how the tool works", () => {
    const report = collectDiagnostics(healthy());
    expect(report.unavailable).toEqual([]);
  });

  it("says why delegation is unavailable before discovery, when isolation is off and when no repository resolved", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        config: { ...defaultConfig, enabled: false, adapter: "off" },
        adapter: fixtureAdapter(),
      }),
    );
    expect(report.unavailable.map((entry) => entry.id)).toEqual([
      "isolation",
      "delegation",
      "primary-guard",
    ]);
    expect(report.unavailable[0]?.reason).toBe(
      "workspace isolation is disabled by configuration, so write-capable launches are not isolated",
    );
  });

  it("lists retained results that wait for a decision, and ignores settled ones", () => {
    const report = collectDiagnostics(
      healthy({
        delegations: [
          fixtureDelegation({ id: "deleg-pending", integrationStatus: "pending" }),
          fixtureDelegation({ id: "deleg-merged", integrationStatus: "merged" }),
          fixtureDelegation({
            id: "deleg-conflict",
            taskId: null,
            childWorkspaceId: null,
            role: "verify",
            integrationStatus: "conflict",
          }),
        ],
      }),
    );
    expect(report.pendingIntegrations.map((entry) => entry.delegationId)).toEqual([
      "deleg-pending",
      "deleg-conflict",
    ]);
    const lines = renderDiagnostics(report);
    expect(lines).toContain("pending integrations: 2");
    expect(lines).toContain(
      "  deleg-pending (worker, pending): decide with workspace_reconcile: inspect the retained changeset, then integrate or discard it",
    );
    expect(lines).toContain(
      "  deleg-conflict (verify, conflict): resolve the conflicting paths, then retry or discard the changeset",
    );
    expect(lines.join("\n")).not.toContain("deleg-merged");
  });

  it("lists operations that never finished with the way to recover, and ignores finished ones", () => {
    const report = collectDiagnostics(
      healthy({
        journal: [
          fixtureJournalEntry({ id: 7, scope: "reconcile", operation: "publish" }),
          fixtureJournalEntry({ id: 8, scope: "ws-1", operation: "mystery_op" }),
          fixtureJournalEntry({ id: 9, operation: "workspace_remove", state: "completed" }),
          fixtureJournalEntry({ id: 10, operation: "workspace_remove", state: "failed" }),
        ],
      }),
    );
    const lines = renderDiagnostics(report);
    expect(lines).toContain("unfinished operations: 2");
    expect(lines).toContain(
      "  #7 reconcile/publish: replay a complete publication or roll back a partial one",
    );
    expect(lines).toContain(
      "  #8 ws-1/mystery_op: inspect the journal entry before retrying the operation",
    );
    expect(lines.join("\n")).not.toContain("#9");
    expect(lines.join("\n")).not.toContain("#10");
  });

  it("never renders journal payloads or credentials", () => {
    const report = collectDiagnostics(
      healthy({
        journal: [
          fixtureJournalEntry({
            id: 3,
            operation: "session_identity",
            scope: "session:sess-1",
            payload: { token: "sk-journal-SECRET", content: "file contents marker" },
          }),
        ],
      }),
    );
    const text = renderDiagnostics(report).join("\n");
    expect(text).not.toContain("sk-journal-SECRET");
    expect(text).not.toContain("file contents marker");
    expect(text).toContain(
      "#3 session:sess-1/session_identity: complete or discard the interrupted session naming",
    );
  });

  it("does not report configuration, adapter versions, targets or state paths", () => {
    const text = renderDiagnostics(collectDiagnostics(healthy())).join("\n");
    for (const noise of ["config.", "adapter.", "target.", "state.", "repository.", "session."]) {
      expect(text).not.toContain(noise);
    }
  });
});

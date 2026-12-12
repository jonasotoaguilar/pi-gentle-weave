import { describe, expect, it } from "vitest";
import type { DiscoveryResult } from "../../../src/core/adapter/index.ts";
import {
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
} from "../../../src/core/adapter/index.ts";
import { defaultConfig, type WorkspaceConfig } from "../../../src/core/config.ts";
import { collectDiagnostics, renderDiagnostics } from "../../../src/core/diagnostics/index.ts";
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

const SUPPORTED_DISCOVERY: DiscoveryResult = {
  present: true,
  capabilities: {
    toolCallMutation: "supported",
    backgroundMode: "supported",
    nestedDelegation: "unsupported",
    continuation: "supported",
    batchLaunch: "supported",
    completionHook: "unsupported",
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

describe("collectDiagnostics", () => {
  it("reports the adapter, every discovered capability and the pinned targets", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({ adapter: fixtureAdapter({ discovery: SUPPORTED_DISCOVERY }) }),
    );

    expect(report.adapter.name).toBe("gentle-shell");
    expect(report.adapter.version).toBe("5.3.0");
    expect(report.adapter.discovered).toBe(true);
    expect(report.adapter.capabilities).toEqual([
      { name: "toolCallMutation", verdict: "supported" },
      { name: "backgroundMode", verdict: "supported" },
      { name: "nestedDelegation", verdict: "unsupported" },
      { name: "continuation", verdict: "supported" },
      { name: "batchLaunch", verdict: "supported" },
      { name: "completionHook", verdict: "unsupported" },
    ]);
    expect(report.targets).toEqual({ pi: "1.10.0", gentleShell: "5.3.0" });
    expect(renderDiagnostics(report)).toEqual(
      expect.arrayContaining([
        "adapter.name: gentle-shell",
        "adapter.version: 5.3.0",
        "adapter.discovered: yes",
        "adapter.capability.toolCallMutation: supported",
        "adapter.capability.nestedDelegation: unsupported",
        "target.pi: 1.10.0",
        "target.gentleShell: 5.3.0",
      ]),
    );
  });

  it("marks every capability unknown before discovery and says why the adapter is unavailable", () => {
    const report = collectDiagnostics(diagnosticsDeps());
    expect(report.adapter.discovered).toBe(false);
    expect(report.adapter.capabilities.map((entry) => entry.verdict)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(report.unavailable).toContainEqual({
      id: "delegation",
      reason:
        "the delegation adapter has not been discovered yet, so no launch is intercepted or isolated",
    });
    expect(renderDiagnostics(report)).toContain("adapter.capability.continuation: unknown");
  });

  it("lists unsupported capabilities and write-capable paths as unavailable with their reason", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({ adapter: fixtureAdapter({ discovery: SUPPORTED_DISCOVERY }) }),
    );
    const ids = report.unavailable.map((entry) => entry.id);
    expect(ids).toContain("capability:nestedDelegation");
    expect(ids).toContain("capability:completionHook");
    expect(ids).toContain(`${GENTLE_SHELL_RUN_TOOL}.repository_root`);
    expect(ids).toContain(`${GENTLE_SHELL_RUN_TOOL}.nested`);
    expect(ids).not.toContain("capability:toolCallMutation");
    // The continuation tool was discovered, so continuing is not reported as unavailable.
    expect(ids).not.toContain(GENTLE_SHELL_CONTINUE_TOOL);
    const nested = report.unavailable.find((entry) => entry.id === "capability:nestedDelegation");
    expect(nested?.reason).toBe(
      "a delegated agent could launch an unisolated writer, so nested delegation is refused",
    );
  });

  it("maps the workspace bound to the current session with its lease", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        repository: fixtureRepository(),
        session: fixtureSession(),
        workspaces: [fixtureWorkspace()],
        lease: fixtureLease(),
      }),
    );

    expect(report.session).toEqual({
      id: "sess-1",
      cwd: "/fixtures/feature",
      mapping: "bound",
      primaryCheckout: false,
    });
    expect(report.workspace).toEqual({
      workspaceId: "ws-1",
      displayName: "feature",
      path: "/fixtures/feature",
      branch: "workspace/feature",
      lifecycle: "active",
      provenance: "manual",
      kind: "root",
      pathExists: true,
      lease: { generation: 3, ownerSessionId: "sess-1", ownerPid: 4242 },
    });
    const lines = renderDiagnostics(report);
    expect(lines).toEqual(
      expect.arrayContaining([
        "session.mapping: bound",
        "session.primaryCheckout: no",
        "workspace.id: ws-1",
        "workspace.lifecycle: active",
        "workspace.provenance: manual",
        "workspace.lease: generation=3 session=sess-1 pid=4242",
      ]),
    );
  });

  it("reports a missing bound workspace as blocked writes without guessing another checkout", () => {
    const deps = diagnosticsDeps({
      repository: fixtureRepository(),
      session: fixtureSession(),
      workspaces: [fixtureWorkspace({ lifecycle: "archived" })],
      pathExists: (path) => path !== "/fixtures/feature",
    });
    const report = collectDiagnostics(deps);

    expect(report.session?.mapping).toBe("missing");
    expect(report.workspace?.pathExists).toBe(false);
    expect(report.unavailable).toContainEqual({
      id: "workspace-writes",
      reason:
        "the workspace recorded for this conversation is unusable (the registry lifecycle is archived; its directory no longer exists); writes stay blocked until it is restored",
    });
    const lines = renderDiagnostics(report);
    expect(lines).toContain("session.mapping: missing");
    expect(lines).toContain("workspace.pathExists: no");
  });

  it("flags a session that started in the protected primary checkout", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        repository: fixtureRepository(),
        session: fixtureSession({ cwd: "/fixtures/repo", workspaceId: null }),
      }),
    );
    expect(report.session).toEqual({
      id: "sess-1",
      cwd: "/fixtures/repo",
      mapping: "unbound",
      primaryCheckout: true,
    });
    expect(report.workspace).toBeNull();
    expect(renderDiagnostics(report)).toContain("session.primaryCheckout: yes");
  });

  it("lists pending integrations with their status and the recovery action", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        delegations: [
          fixtureDelegation({ id: "deleg-pending", integrationStatus: "pending" }),
          fixtureDelegation({ id: "deleg-merged", integrationStatus: "merged" }),
          fixtureDelegation({
            id: "deleg-conflict",
            taskId: null,
            childWorkspaceId: null,
            role: "verify",
            integrationStatus: "conflict",
            executionStatus: "succeeded",
          }),
        ],
      }),
    );

    expect(report.pendingIntegrations).toEqual([
      {
        delegationId: "deleg-pending",
        workspaceId: "ws-child",
        role: "worker",
        executionStatus: "succeeded",
        integrationStatus: "pending",
        recovery:
          "decide with workspace_reconcile: inspect the retained changeset, then integrate or discard it",
      },
      {
        delegationId: "deleg-conflict",
        workspaceId: null,
        role: "verify",
        executionStatus: "succeeded",
        integrationStatus: "conflict",
        recovery: "resolve the conflicting paths, then retry or discard the changeset",
      },
    ]);
    const lines = renderDiagnostics(report);
    expect(lines).toContain("integration.count: 2");
    expect(lines).toContain(
      "integration: deleg-pending workspace=ws-child role=worker execution=succeeded integration=pending recovery=decide with workspace_reconcile: inspect the retained changeset, then integrate or discard it",
    );
    expect(lines).not.toContain(expect.stringContaining("deleg-merged"));
  });

  it("lists unresolved journal entries with their recovery action and ignores finished ones", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        journal: [
          fixtureJournalEntry({
            id: 7,
            scope: "reconcile",
            operation: "publish",
            state: "started",
          }),
          fixtureJournalEntry({
            id: 8,
            scope: "repo:repo-1",
            operation: "workspace_create",
            state: "started",
          }),
          fixtureJournalEntry({
            id: 9,
            scope: "ws-1",
            operation: "workspace_relocate",
            state: "started",
          }),
          fixtureJournalEntry({ id: 10, scope: "ws-1", operation: "mystery_op", state: "started" }),
          fixtureJournalEntry({
            id: 11,
            scope: "ws-1",
            operation: "workspace_remove",
            state: "completed",
          }),
          fixtureJournalEntry({
            id: 12,
            scope: "ws-1",
            operation: "workspace_remove",
            state: "failed",
          }),
        ],
      }),
    );

    expect(report.unresolvedJournal).toEqual([
      {
        id: 7,
        scope: "reconcile",
        operation: "publish",
        state: "started",
        recovery: "replay a complete publication or roll back a partial one",
      },
      {
        id: 8,
        scope: "repo:repo-1",
        operation: "workspace_create",
        state: "started",
        recovery: "confirm or clean up the interrupted provisional workspace",
      },
      {
        id: 9,
        scope: "ws-1",
        operation: "workspace_relocate",
        state: "started",
        recovery: "confirm or revert the pending physical relocation",
      },
      {
        id: 10,
        scope: "ws-1",
        operation: "mystery_op",
        state: "started",
        recovery: "inspect the journal entry before retrying the operation",
      },
    ]);
    const lines = renderDiagnostics(report);
    expect(lines).toContain("journal.count: 4");
    expect(lines).toContain(
      "journal: #7 reconcile/publish state=started recovery=replay a complete publication or roll back a partial one",
    );
  });

  it("summarizes the configuration without ever reporting hook commands", () => {
    const config: WorkspaceConfig = {
      ...defaultConfig,
      strict: false,
      adapter: "off",
      debug: true,
      provisioning: { allowlist: ["dist/**", "*.tsbuildinfo"], nodeModules: "clone" },
      retention: { keepChangesets: false, maxConcurrentChildren: 2 },
      hooks: {
        before_workspace_create: [
          { command: "curl -Ss -H 'Authorization: Bearer sk-live-SECRET' https://example.test" },
          { command: "echo second", onFailure: "warn" },
        ],
        after_reconcile: [{ command: "make verify" }],
      },
    };
    const report = collectDiagnostics(diagnosticsDeps({ config, session: fixtureSession() }));

    expect(report.config).toEqual({
      enabled: true,
      rolePolicies: defaultConfig.rolePolicies,
      strict: false,
      adapter: "off",
      layout: defaultConfig.layout,
      naming: defaultConfig.naming,
      relocation: defaultConfig.relocation,
      provisioning: { allowlist: ["dist/**", "*.tsbuildinfo"], nodeModules: "clone" },
      hooks: { before_workspace_create: 2, after_reconcile: 1 },
      retention: { keepChangesets: false, maxConcurrentChildren: 2 },
      debug: true,
    });

    const lines = renderDiagnostics(report);
    expect(lines).toEqual(
      expect.arrayContaining([
        "config.enabled: yes",
        "config.strict: no",
        "config.adapter: off",
        "config.debug: yes",
        "config.rolePolicy.worker: isolated_write",
        "config.rolePolicy.unknown: untouched",
        "config.layout.provisionalDir: .pi-worktrees",
        "config.naming.baseRef: <none>",
        "config.provisioning.allowlist: dist/**",
        "config.provisioning.allowlist: *.tsbuildinfo",
        "config.provisioning.nodeModules: clone",
        "config.hooks.count: 2",
        "config.hook.before_workspace_create: 2",
        "config.hook.after_reconcile: 1",
        "config.retention.keepChangesets: no",
        "config.retention.maxConcurrentChildren: 2",
      ]),
    );
    expect(lines.some((line) => line.includes("sk-live-SECRET"))).toBe(false);
    expect(lines.some((line) => line.includes("Authorization"))).toBe(false);
    expect(lines.some((line) => line.includes("make verify"))).toBe(false);
  });

  it("reports an adapter turned off and isolation disabled as unavailable capabilities", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        config: { ...defaultConfig, enabled: false, adapter: "off" },
        adapter: fixtureAdapter(),
      }),
    );
    const ids = report.unavailable.map((entry) => entry.id);
    expect(ids).toEqual(["isolation", "delegation", "primary-guard"]);
    expect(report.unavailable[0]?.reason).toBe(
      "workspace isolation is disabled by configuration, so write-capable launches are not isolated",
    );
    expect(report.session).toBeNull();
    expect(renderDiagnostics(report)).toContain("session.mapping: none");
  });

  it("renders a complete report as stable greppable lines in a fixed order", () => {
    const report = collectDiagnostics(diagnosticsDeps());

    expect(renderDiagnostics(report)).toEqual([
      "adapter.name: gentle-shell",
      "adapter.version: 5.3.0",
      "adapter.discovered: no",
      "adapter.capability.toolCallMutation: unknown",
      "adapter.capability.backgroundMode: unknown",
      "adapter.capability.nestedDelegation: unknown",
      "adapter.capability.continuation: unknown",
      "adapter.capability.batchLaunch: unknown",
      "adapter.capability.completionHook: unknown",
      "target.pi: 1.10.0",
      "target.gentleShell: 5.3.0",
      "repository.id: <none>",
      "repository.primary: <none>",
      "repository.commonDir: <none>",
      "state.dir: /tmp/pi-ws-state",
      "state.registry: /tmp/pi-ws-state/registry.db",
      "session.id: <none>",
      "session.cwd: <none>",
      "session.mapping: none",
      "session.primaryCheckout: no",
      "workspace.id: <none>",
      "workspace.name: <none>",
      "workspace.path: <none>",
      "workspace.branch: <none>",
      "workspace.lifecycle: <none>",
      "workspace.provenance: <none>",
      "workspace.kind: <none>",
      "workspace.pathExists: no",
      "workspace.lease: <none>",
      "integration.count: 0",
      "journal.count: 0",
      "config.enabled: yes",
      "config.rolePolicy.worker: isolated_write",
      "config.rolePolicy.verify: isolated_verify",
      "config.rolePolicy.explore: untouched",
      "config.rolePolicy.unknown: untouched",
      "config.strict: yes",
      "config.adapter: auto",
      "config.layout.provisionalDir: .pi-worktrees",
      "config.layout.identifiedDirSuffix: -worktrees",
      "config.layout.childRoot: .pi-worktrees/.children",
      "config.naming.provisionalBranchPrefix: workspace/",
      "config.naming.baseRef: <none>",
      "config.relocation.deferred: yes",
      "config.provisioning.allowlist: <none>",
      "config.provisioning.nodeModules: private",
      "config.hooks.count: 0",
      "config.retention.keepChangesets: yes",
      "config.retention.maxConcurrentChildren: 4",
      "config.debug: no",
      "unavailable.count: 2",
      "unavailable: delegation: the delegation adapter has not been discovered yet, so no launch is intercepted or isolated",
      "unavailable: primary-guard: no protected primary checkout was resolved, so the primary-checkout write guard is inactive",
    ]);
  });

  it("reports repository identity and the state directory layout", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
        repository: fixtureRepository(),
        registryPath: "/var/state/registry.db",
        stateDir: "/var/state",
      }),
    );
    expect(report.repository).toEqual({
      id: "repo-1",
      primaryPath: "/fixtures/repo",
      commonDir: "/fixtures/repo/.git",
    });
    expect(report.state).toEqual({ dir: "/var/state", registryPath: "/var/state/registry.db" });
    const lines = renderDiagnostics(report);
    expect(lines).toEqual(
      expect.arrayContaining([
        "repository.id: repo-1",
        "repository.primary: /fixtures/repo",
        "repository.commonDir: /fixtures/repo/.git",
        "state.dir: /var/state",
        "state.registry: /var/state/registry.db",
      ]),
    );
    expect(lines).not.toContain(
      "unavailable: primary-guard: no protected primary checkout was resolved, so the primary-checkout write guard is inactive",
    );
  });

  it("never renders journal payloads or credentials", () => {
    const report = collectDiagnostics(
      diagnosticsDeps({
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
    const lines = renderDiagnostics(report);
    expect(lines.some((line) => line.includes("sk-journal-SECRET"))).toBe(false);
    expect(lines.some((line) => line.includes("file contents marker"))).toBe(false);
    expect(lines).toContain(
      "journal: #3 session:sess-1/session_identity state=started recovery=complete or discard the interrupted session naming",
    );
  });
});

import type { DelegationAdapter } from "../../src/core/adapter/index.ts";
import type { WorkspaceConfig } from "../../src/core/config.ts";
import { defaultConfig } from "../../src/core/config.ts";
import type { ReconcileResult } from "../../src/core/lifecycle/index.ts";
import type { Registry } from "../../src/core/registry/index.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import type {
  PiCommandDefinition,
  PiContext,
  PiHost,
  PiNotice,
  PiToolInfo,
  PiUi,
} from "../../src/pi/api.ts";
import type {
  LeaseBinding,
  RuntimeRepository,
  RuntimeState,
  SessionBinding,
} from "../../src/pi/runtime.ts";

export type Handler = (event: unknown, ctx: PiContext) => unknown;

/** In-memory Pi extension API: events, commands and messages, with no Pi process. */
export interface FakePi extends PiHost {
  readonly events: Map<string, Handler[]>;
  readonly commands: Map<string, PiCommandDefinition>;
  readonly notifications: PiNotice[];
  readonly sentMessages: Array<{ customType: string; content: string; display: boolean }>;
  /** Dispatch one event through every registered handler; later handlers see mutations. */
  fire(event: string, payload: unknown, ctx?: PiContext): Promise<unknown>;
}

export interface FakePiOptions {
  settings?: unknown;
  tools?: readonly PiToolInfo[];
}

export function createFakePi(options: FakePiOptions = {}): FakePi {
  const events = new Map<string, Handler[]>();
  const commands = new Map<string, PiCommandDefinition>();
  const notifications: PiNotice[] = [];
  const sentMessages: Array<{ customType: string; content: string; display: boolean }> = [];

  const on = ((event: string, handler: Handler) => {
    const list = events.get(event) ?? [];
    list.push(handler);
    events.set(event, list);
    return () => {
      const current = events.get(event) ?? [];
      events.set(
        event,
        current.filter((candidate) => candidate !== handler),
      );
    };
  }) as PiHost["on"];

  const pi = {
    on,
    registerCommand(name: string, definition: PiCommandDefinition) {
      commands.set(name, definition);
    },
    getSettings: () => options.settings ?? {},
    getAllTools: () => options.tools ?? [],
    sendMessage(message: { customType: string; content: string; display: boolean }) {
      sentMessages.push(message);
    },
  } satisfies PiHost;

  const fake: FakePi = {
    ...pi,
    events,
    commands,
    notifications,
    sentMessages,
    async fire(event, payload, ctx = createFakeContext()) {
      let result: unknown;
      for (const handler of events.get(event) ?? []) {
        const handled = await handler(payload, ctx);
        if (handled !== undefined) result = handled;
      }
      return result;
    },
  };
  return fake;
}

export interface FakeContextOptions {
  cwd?: string;
  /** Cwd recorded in the session (what a resume uses); defaults to `cwd`. */
  recordedCwd?: string;
  sessionId?: string;
  sessionFile?: string | null;
  sessionName?: string | null;
}

export type FakeContext = PiContext & {
  notifications: PiNotice[];
  answers: { confirm?: boolean; select?: string; input?: string };
  /** Number of confirmation prompts shown, so tests can prove nothing asked. */
  confirmCalls: number;
};

export function createFakeContext(options: FakeContextOptions = {}): FakeContext {
  const notifications: PiNotice[] = [];
  const answers: FakeContext["answers"] = {};
  const counters = { confirmCalls: 0 };
  const cwd = options.cwd ?? "/tmp/pi-workspaces";
  const ui: PiUi & { notifications: PiNotice[]; answers: FakeContext["answers"] } = {
    notifications,
    answers,
    notify(message, kind) {
      notifications.push({ kind: kind ?? "info", message });
    },
    async confirm() {
      counters.confirmCalls += 1;
      return answers.confirm === true;
    },
    async select() {
      return answers.select;
    },
    async input() {
      return answers.input;
    },
  };
  return {
    cwd,
    hasUI: true,
    ui,
    notifications,
    answers,
    get confirmCalls() {
      return counters.confirmCalls;
    },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "session-1",
      getCwd: () => options.recordedCwd ?? cwd,
      getSessionFile: () => options.sessionFile ?? null,
      getSessionName: () => options.sessionName ?? null,
    },
  };
}

/** A complete workspace record; every field the runtime reads has a default. */
export function workspaceRecord(overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  return {
    id: "ws-1",
    repositoryId: "repo-1",
    kind: "root",
    provenance: "automatic",
    lifecycle: "provisional",
    creationState: "created",
    displayName: "workspace-1",
    namingSource: "provisional",
    path: "/tmp/managed/workspace-1",
    previousPaths: [],
    branch: "workspace/1",
    baseRevision: "0123456789abcdef",
    recoveryRevision: null,
    gitAdminDir: null,
    primaryOdd: null,
    associatedOdds: [],
    activeOdd: null,
    parentWorkspaceId: null,
    pendingMove: null,
    createdAt: 0,
    updatedAt: 0,
    lastActivityAt: 0,
    ...overrides,
  };
}

export function testConfig(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return { ...defaultConfig, ...overrides };
}

export interface StubAdapterOptions {
  tools?: DelegationAdapter["discovery"]["tools"];
  capabilities?: DelegationAdapter["discovery"]["capabilities"];
  present?: boolean;
  agents?: DelegationAdapter["discovery"]["agents"];
  classify?: DelegationAdapter["classify"];
  capabilitiesFor?: DelegationAdapter["capabilitiesFor"];
  prepare?: DelegationAdapter["prepare"];
}

/** Delegation adapter stub: discovery is injected, prepare is scripted per test. */
export function createStubAdapter(options: StubAdapterOptions = {}): DelegationAdapter {
  const discovery = {
    present: options.present ?? true,
    tools: options.tools ?? [],
    agents: options.agents ?? {},
    capabilities: options.capabilities ?? {
      toolCallMutation: "supported" as const,
      backgroundMode: "supported" as const,
      nestedDelegation: "supported" as const,
      continuation: "supported" as const,
      batchLaunch: "supported" as const,
      completionHook: "unsupported" as const,
    },
  };
  return {
    name: "gentle-shell",
    version: "5.3.0",
    discovery,
    discover: () => discovery,
    classify: options.classify ?? (() => "worker"),
    capabilitiesFor: options.capabilitiesFor ?? (() => ({})),
    prepare:
      options.prepare ??
      (async (launch) => ({
        role: launch.role,
        policy: "isolated_write",
        decision: "isolated",
        workspaceId: null,
        workspaceRoot: null,
        reason: null,
      })),
    observe: () => ({
      delegationId: null,
      attemptId: null,
      taskId: null,
      correlated: false,
      executionStatus: null,
      integrationStatus: null,
    }),
    cancel: () => ({ delegation: null, executionStatus: null, integrationStatus: null }),
    continue: async () => ({
      delegationId: "delegation-1",
      attemptId: null,
      role: null,
      parentWorkspaceId: null,
      action: "unavailable",
      workspaceId: null,
      workspaceRoot: null,
      notice: "",
      reason: "unavailable in tests",
    }),
    publishIntegration: (input) => {
      const delegation = input.registry.delegations.get(input.delegationId);
      if (delegation === null) throw new Error(`delegation not found: ${input.delegationId}`);
      const integration = input.registry.integrations.create({
        workspaceId: delegation.childWorkspaceId ?? delegation.parentWorkspaceId,
        delegationId: delegation.id,
        status: input.status,
        sourceRevision: input.sourceRevision ?? null,
        targetRevision: input.targetRevision ?? null,
      });
      return {
        delegation: input.registry.delegations.setIntegrationStatus(delegation.id, input.status),
        integration,
      };
    },
  };
}

export interface RuntimeStateInput {
  adapter: DelegationAdapter;
  binding: SessionBinding;
  registry?: Registry | null;
  config?: WorkspaceConfig;
  repository?: RuntimeRepository | null;
  reconcile?: ReconcileResult | null;
  lease?: LeaseBinding | null;
  stateDir?: string;
  sessionId?: string;
}

export function runtimeState(input: RuntimeStateInput): RuntimeState {
  return {
    config: input.config ?? testConfig(),
    adapter: input.adapter,
    registry: input.registry ?? null,
    repository:
      input.repository ??
      ({
        id: "repo-1",
        commonDir: "/tmp/repo/.git",
        topLevel: "/tmp/repo",
        primaryPath: "/tmp/repo",
      } satisfies RuntimeRepository),
    reconcile: input.reconcile ?? null,
    stateDir: input.stateDir ?? "/tmp/pi-workspaces-state",
    sessionId: input.sessionId ?? "session-1",
    discovery: {
      sessionDir: null,
      source: null,
      imported: 0,
      skipped: 0,
      unavailable: "discovery did not run in this session",
    },
    binding: input.binding,
    lease: input.lease ?? null,
    notified: new Set<string>(),
    completed: new Set<string>(),
  };
}

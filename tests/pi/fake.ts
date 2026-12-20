import { readFileSync } from "node:fs";
import type { DelegationAdapter } from "../../lib/adapter/index.ts";
import type {
  PiBeforeAgentStartResult,
  PiCommandContext,
  PiCommandDefinition,
  PiContext,
  PiHost,
  PiInputResult,
  PiNotice,
  PiReplacedContext,
  PiSessionEntry,
  PiSessionReplacement,
  PiSessionSwitchOptions,
  PiToolDefinition,
  PiToolInfo,
  PiUi,
} from "../../lib/api.ts";
import type { WorkspaceConfig } from "../../lib/config.ts";
import { defaultConfig } from "../../lib/config.ts";
import type { ReconcileResult } from "../../lib/lifecycle/index.ts";
import type { Registry } from "../../lib/registry/index.ts";
import type { RuntimeRepository, RuntimeState, SessionBinding } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";

export type Handler = (event: unknown, ctx: PiContext) => unknown;

/** In-memory Pi extension API: events, commands and messages, with no Pi process. */
export interface FakePi extends PiHost {
  readonly events: Map<string, Handler[]>;
  readonly commands: Map<string, PiCommandDefinition>;
  /** Shortcuts registered through `registerShortcut`, by key. */
  // biome-ignore lint/suspicious/noExplicitAny: the shortcut context is whatever the test passes
  readonly shortcuts: Map<string, { description: string; handler: (ctx: any) => void }>;
  /** Custom tools registered through `registerTool`, by name. */
  readonly tools: Map<string, PiToolDefinition>;
  /** Top-level tools the model sees; `codemode`/`deferred`/`hidden` tools stay out. */
  readonly activeTools: Set<string>;
  readonly notifications: PiNotice[];
  readonly sentMessages: Array<{
    customType: string;
    content: string;
    display: boolean;
    details?: unknown;
    options?: { triggerTurn?: boolean } | undefined;
  }>;
  /** Messages submitted through `sendUserMessage`, in order. */
  readonly userMessages: Array<{ text: string; expandPromptTemplates: boolean }>;
  /** Session entries appended through `appendEntry`, in order. */
  readonly entries: Array<{ type: string; data: unknown }>;
  /** Events emitted through `emit`, in order. */
  readonly emitted: Array<{ name: string; data: unknown }>;
  /** Session titles written through `setSessionName`, in order. */
  readonly sessionNames: string[];
  /** Prompts that actually started an agent run, with the cwd the run executed in. */
  readonly agentRuns: Array<{ text: string; cwd: string }>;
  /** The context of the live session; replaced by every session switch. */
  live: FakeContext;
  /** Dispatch one event through every registered handler; later handlers see mutations. */
  fire(event: string, payload: unknown, ctx?: PiContext): Promise<unknown>;
  /**
   * Type one line the way a user would: `/command` runs the command, anything else goes through
   * the `input` event and starts an agent run unless a handler handled it.
   */
  submit(text: string, ctx?: FakeContext): Promise<{ handled: boolean }>;
  /** Wait for commands started by `sendUserMessage` to finish. */
  settle(): Promise<void>;
}

export interface FakePiOptions {
  settings?: unknown;
  tools?: readonly PiToolInfo[];
}

export function createFakePi(options: FakePiOptions = {}): FakePi {
  const events = new Map<string, Handler[]>();
  const commands = new Map<string, PiCommandDefinition>();
  const tools = new Map<string, PiToolDefinition>();
  const activeTools = new Set<string>();
  // biome-ignore lint/suspicious/noExplicitAny: the shortcut context is whatever the test passes
  const shortcuts = new Map<string, { description: string; handler: (ctx: any) => void }>();
  const sessionNames: string[] = [];
  const notifications: PiNotice[] = [];
  const sentMessages: FakePi["sentMessages"] = [];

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

  const userMessages: FakePi["userMessages"] = [];
  const entries: FakePi["entries"] = [];
  const emitted: FakePi["emitted"] = [];
  const agentRuns: FakePi["agentRuns"] = [];
  const pending: Array<Promise<unknown>> = [];
  let live = createFakeContext();

  async function fireEvent(event: string, payload: unknown, ctx: PiContext): Promise<unknown> {
    let result: unknown;
    for (const handler of events.get(event) ?? []) {
      const handled = await handler(payload, ctx);
      if (handled !== undefined) result = handled;
    }
    return result;
  }

  async function runCommand(line: string, ctx: FakeContext): Promise<boolean> {
    const [name = "", ...rest] = line.slice(1).split(" ");
    const definition = commands.get(name);
    if (definition === undefined) return false;
    await definition.handler(rest.join(" "), ctx);
    return true;
  }

  async function deliver(
    text: string,
    source: "interactive" | "extension",
    ctx: FakeContext,
  ): Promise<{ handled: boolean }> {
    const result = (await fireEvent("input", { type: "input", text, source }, ctx)) as
      | PiInputResult
      | undefined;
    if (result?.action === "handled") return { handled: true };
    const prompt = result?.action === "transform" ? result.text : text;
    const started = (await fireEvent(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    )) as PiBeforeAgentStartResult | undefined;
    if (started?.message !== undefined) {
      const message = started.message;
      sentMessages.push({
        customType: message.customType,
        content:
          typeof message.content === "string"
            ? message.content
            : message.content
                .map((item) =>
                  typeof item === "object" && item !== null && "text" in item
                    ? String((item as { text: unknown }).text)
                    : "",
                )
                .join("\n"),
        display: message.display,
        ...(message.details === undefined ? {} : { details: message.details }),
      });
      ctx.sessionEntries.push({
        type: "custom_message",
        id: `before-start-${ctx.sessionEntries.length + 1}`,
        customType: message.customType,
        content: message.content,
        display: message.display,
        ...(message.details === undefined ? {} : { details: message.details }),
        timestamp: new Date().toISOString(),
      });
    }
    agentRuns.push({ text: prompt, cwd: ctx.cwd });
    return { handled: false };
  }

  const pi = {
    on,
    sendUserMessage(text: string, options?: { expandPromptTemplates?: boolean }) {
      const expand = options?.expandPromptTemplates === true;
      userMessages.push({ text, expandPromptTemplates: expand });
      const ctx = live;
      pending.push(
        expand && text.startsWith("/") && commands.has(text.slice(1).split(" ")[0] ?? "")
          ? runCommand(text, ctx)
          : deliver(text, "extension", ctx),
      );
    },
    registerCommand(name: string, definition: PiCommandDefinition) {
      commands.set(name, definition);
    },
    registerTool(definition: PiToolDefinition) {
      tools.set(definition.name, definition);
      const exposure = definition.exposure ?? "direct";
      if (exposure === "direct" || exposure === "model-only") {
        activeTools.add(definition.name);
      } else {
        activeTools.delete(definition.name);
      }
    },
    registerShortcut(
      key: string,
      // biome-ignore lint/suspicious/noExplicitAny: the shortcut context is whatever the test passes
      definition: { description: string; handler: (ctx: any) => void },
    ) {
      shortcuts.set(key, definition);
    },
    setSessionName(name: string) {
      sessionNames.push(name);
    },
    getSettings: () => options.settings ?? {},
    getAllTools: () => options.tools ?? [],
    sendMessage(
      message: { customType: string; content: string; display: boolean; details?: unknown },
      options?: { triggerTurn?: boolean },
    ) {
      sentMessages.push({ ...message, options });
    },
    appendEntry(type: string, data: unknown) {
      entries.push({ type, data });
    },
    emit(name: string, data: unknown) {
      emitted.push({ name, data });
    },
  } satisfies PiHost;

  const fake: FakePi = {
    ...pi,
    events,
    commands,
    tools,
    activeTools,
    shortcuts,
    sessionNames,
    notifications,
    sentMessages,
    userMessages,
    entries,
    emitted,
    agentRuns,
    get live() {
      return live;
    },
    set live(ctx: FakeContext) {
      live = ctx;
    },
    async fire(event, payload, ctx = createFakeContext()) {
      return fireEvent(event, payload, ctx);
    },
    async submit(text, ctx = live) {
      live = ctx;
      if (text.startsWith("/") && (await runCommand(text, ctx))) return { handled: true };
      return deliver(text, "interactive", ctx);
    },
    async settle() {
      while (pending.length > 0) await pending.shift();
    },
  };
  hostOf.set(fake, { fireEvent, deliver, setLive: (ctx) => (live = ctx) });
  return fake;
}

interface HostInternals {
  fireEvent(event: string, payload: unknown, ctx: PiContext): Promise<unknown>;
  deliver(
    text: string,
    source: "interactive" | "extension",
    ctx: FakeContext,
  ): Promise<{ handled: boolean }>;
  setLive(ctx: FakeContext): void;
}

const hostOf = new WeakMap<FakePi, HostInternals>();

export interface FakeContextOptions {
  cwd?: string;
  /** Cwd recorded in the session (what a resume uses); defaults to `cwd`. */
  recordedCwd?: string;
  sessionId?: string;
  sessionFile?: string | null;
  sessionName?: string | null;
  /** Persisted session entries returned by `sessionManager.getEntries()`. */
  sessionEntries?: PiSessionEntry[];
  /** Host whose session this context belongs to; required for `switchSession`/`newSession`. */
  host?: FakePi;
}

export type FakeContext = PiCommandContext & {
  /** Every session switch requested through this context, in order. */
  switches: Array<{ file: string | null; cancelled: boolean }>;
  notifications: PiNotice[];
  answers: { confirm?: boolean; select?: string; input?: string; switchCancelled?: boolean };
  /** Number of confirmation prompts shown, so tests can prove nothing asked. */
  confirmCalls: number;
  /** Persisted session entries visible through `sessionManager.getEntries()`. */
  readonly sessionEntries: PiSessionEntry[];
  /** Custom messages sent through this context, with their options. */
  readonly sentMessages: Array<{
    customType: string;
    content: string;
    display: boolean;
    details?: unknown;
    options?: { triggerTurn?: boolean } | undefined;
  }>;
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean },
  ): void;
};

export function createFakeContext(options: FakeContextOptions = {}): FakeContext {
  const notifications: PiNotice[] = [];
  const answers: FakeContext["answers"] = {};
  const counters = { confirmCalls: 0 };
  const cwd = options.cwd ?? "/tmp/pi-workspaces";
  const optionsHost = options.host;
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
  const switches: FakeContext["switches"] = [];
  const contextSentMessages: FakeContext["sentMessages"] = [];
  const sessionEntries = options.sessionEntries ?? [];
  const context: FakeContext = {
    cwd,
    hasUI: true,
    ui,
    notifications,
    answers,
    switches,
    sessionEntries,
    get confirmCalls() {
      return counters.confirmCalls;
    },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "session-1",
      getCwd: () => options.recordedCwd ?? cwd,
      getSessionFile: () => options.sessionFile ?? null,
      getSessionName: () => options.sessionName ?? null,
      getEntries: () => [...sessionEntries],
      getBranch: () => [...sessionEntries],
    } as PiContext["sessionManager"],
    async switchSession(file, switchOptions) {
      return switchTo(context, file, switchOptions);
    },
    async newSession() {
      switches.push({ file: null, cancelled: false });
      return { cancelled: false };
    },
    sentMessages: contextSentMessages,
    sendMessage(message, options) {
      const record = { ...message, options };
      contextSentMessages.push(record);
      optionsHost?.sentMessages.push(record);
    },
  };
  return context;

  /**
   * Model Pi's session replacement: the switch is offered to `session_before_switch` handlers (any
   * of them may cancel it), the old session shuts down with reason `resume`, the new session starts
   * with the header's cwd and id, then `withSession` runs against the new context.
   */
  async function switchTo(
    old: FakeContext,
    file: string,
    switchOptions?: PiSessionSwitchOptions,
  ): Promise<PiSessionReplacement> {
    const host = options.host;
    const internals = host === undefined ? undefined : hostOf.get(host);
    if (host === undefined || internals === undefined) {
      throw new Error("createFakeContext needs a `host` to switch sessions");
    }
    // A cancelled switch is how Pi reports a `session_before_switch` cancellation: nothing is
    // rebound and the caller must leave the world exactly as it was.
    if (old.answers.switchCancelled === true) {
      switches.push({ file, cancelled: true });
      return { cancelled: true };
    }
    const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "{}") as {
      id: string;
      cwd: string;
    };
    const before = (await internals.fireEvent(
      "session_before_switch",
      { type: "session_before_switch", reason: "resume", targetSessionFile: file },
      old,
    )) as { cancel?: boolean } | undefined;
    if (before?.cancel === true) {
      switches.push({ file, cancelled: true });
      return { cancelled: true };
    }
    switches.push({ file, cancelled: false });
    await internals.fireEvent(
      "session_shutdown",
      { type: "session_shutdown", reason: "resume" },
      old,
    );
    const replacement = createFakeContext({
      cwd: header.cwd,
      sessionId: header.id,
      sessionFile: file,
      host,
    });
    internals.setLive(replacement);
    await internals.fireEvent(
      "session_start",
      {
        type: "session_start",
        reason: "resume",
        ...(old.sessionManager.getSessionFile() === null
          ? {}
          : { previousSessionFile: old.sessionManager.getSessionFile() as string }),
      },
      replacement,
    );
    const replaced: PiReplacedContext & FakeContext = {
      ...replacement,
      async sendUserMessage(text: string) {
        host.userMessages.push({ text, expandPromptTemplates: false });
        await internals.deliver(text, "extension", replacement);
      },
    };
    await switchOptions?.withSession?.(replaced);
    return { cancelled: false };
  }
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
    namingSource: "manual",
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
  leases?: Map<string, number>;
  stateDir?: string;
  sessionId?: string;
  sessionDirectory?: RuntimeState["sessionDirectory"];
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
    sessionDirectory: input.sessionDirectory ?? null,
    discovery: {
      sessionDir: null,
      source: null,
      imported: 0,
      skipped: 0,
      unavailable: "discovery did not run in this session",
    },
    binding: input.binding,
    leases: input.leases ?? new Map<string, number>(),
    pendingMove: null,
    toolNotes: new Map<string, string>(),
    registeredRoots: new Set<string>(),
    notified: new Set<string>(),
    completed: new Set<string>(),
    knownWorktrees: new Set<string>(),
    bashTouched: false,
    toolTouched: false,
  };
}

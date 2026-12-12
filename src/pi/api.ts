/**
 * The slice of the Pi extension API this package uses (Pi 1.10).
 *
 * The real `ExtensionAPI` is structurally richer; `install()` accepts this port so a fake in
 * tests can drive every hook without a Pi process. Events are documented in
 * `docs/extensions.md` of the installed `@earendil-works/pi-coding-agent` package.
 */

export type NoticeKind = "info" | "warning" | "error";

export interface PiNotice {
  kind: NoticeKind;
  message: string;
}

/** Subset of `ctx.ui` (docs/extensions.md#ctxui). */
export interface PiUi {
  notify(message: string, kind?: NoticeKind): void;
  confirm(title: string, message: string): Promise<boolean>;
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
}

/** Read-only session access (docs/extensions.md#ctxsessionmanager). */
export interface PiSessionManager {
  getSessionId(): string;
  getCwd(): string;
  getSessionFile(): string | null;
  getSessionName(): string | null;
}

/** Subset of `ExtensionContext`. */
export interface PiContext {
  cwd: string;
  hasUI: boolean;
  ui: PiUi;
  sessionManager: PiSessionManager;
}

export interface PiSessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface PiSessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
}

/** `before_agent_start` (docs/extensions.md#before_agent_start). */
export interface PiBeforeAgentStartEvent {
  type: "before_agent_start";
  messageType: "user" | "custom";
  systemPrompt: string;
}

/** `tool_call`: `event.input` is mutable and mutations reach the executed tool. */
export interface PiToolCallEvent {
  type: "tool_call";
  toolName: string;
  toolCallId: string;
  input: unknown;
  parentToolCallId?: string;
}

/** `tool_result`: the finalized native delegation result. */
export interface PiToolResultEvent {
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  input: unknown;
  content: readonly unknown[];
  details?: unknown;
  isError: boolean;
  parentToolCallId?: string;
}

/** `message_end`: background delegation completions arrive as custom messages. */
export interface PiMessageEndEvent {
  type: "message_end";
  message: {
    role?: string;
    customType?: string;
    content?: unknown;
    details?: unknown;
  };
}

export interface PiToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface PiBeforeAgentStartResult {
  systemPrompt?: string;
}

export interface PiToolInfo {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface PiCommandDefinition {
  description?: string;
  handler: (args: string, ctx: PiContext) => Promise<void> | void;
}

/** The Pi extension API surface used by `install()`. */
export interface PiHost {
  on(
    event: "session_start",
    handler: (event: PiSessionStartEvent, ctx: PiContext) => Promise<void> | void,
  ): () => void;
  on(
    event: "session_shutdown",
    handler: (event: PiSessionShutdownEvent, ctx: PiContext) => Promise<void> | void,
  ): () => void;
  on(
    event: "before_agent_start",
    handler: (
      event: PiBeforeAgentStartEvent,
      ctx: PiContext,
    ) => Promise<PiBeforeAgentStartResult | undefined> | PiBeforeAgentStartResult | undefined,
  ): () => void;
  on(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: PiContext,
    ) => Promise<PiToolCallResult | undefined> | PiToolCallResult | undefined,
  ): () => void;
  on(
    event: "tool_result",
    handler: (event: PiToolResultEvent, ctx: PiContext) => Promise<void> | void,
  ): () => void;
  on(
    event: "message_end",
    handler: (event: PiMessageEndEvent, ctx: PiContext) => Promise<void> | void,
  ): () => void;
  registerCommand(name: string, definition: PiCommandDefinition): void;
  getSettings(): unknown;
  getAllTools(): readonly PiToolInfo[];
  sendMessage(message: {
    customType: string;
    content: string;
    display: boolean;
    details?: unknown;
  }): void;
}

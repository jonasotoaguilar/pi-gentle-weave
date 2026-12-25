/**
 * The slice of the Pi extension API this package uses (Pi 1.10).
 *
 * The real host API is structurally richer; `install()` accepts this port so a fake in
 * tests can drive every hook without a Pi process.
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

/** One persisted session entry as returned by `sessionManager.getEntries()` (Pi 1.10). */
export interface PiSessionEntry {
  type: string;
  id: string;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  timestamp?: string | number;
  [key: string]: unknown;
}

/** One model-context message passed to the `context` hook. */
export interface PiContextMessage {
  role?: string;
  customType?: string;
  content?: unknown;
  details?: unknown;
  timestamp?: number;
  [key: string]: unknown;
}

/** Read-only session access (docs/extensions.md#ctxsessionmanager). */
export interface PiSessionManager {
  getSessionId(): string;
  getCwd(): string;
  getSessionFile(): string | null;
  getSessionName(): string | null;
  getEntries(): readonly PiSessionEntry[];
}

/** Subset of `ExtensionContext`. */
export interface PiContext {
  cwd: string;
  hasUI: boolean;
  ui: PiUi;
  sessionManager: PiSessionManager;
}

/** Where an `input` event came from (docs/extensions.md#input). */
export type PiInputSource = "interactive" | "rpc" | "extension";

/** `input`: raw user input, before skill and template expansion. */
export interface PiInputEvent {
  type: "input";
  text: string;
  source: PiInputSource;
  streamingBehavior?: "steer" | "followUp";
}

/** `continue` passes the input on, `handled` skips the agent, `transform` rewrites the text. */
export type PiInputResult =
  | { action: "continue" }
  | { action: "handled" }
  | { action: "transform"; text: string };

export interface PiSessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface PiSessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
}

/**
 * `before_agent_start`: `systemPromptOptions.appendSystemPrompt` is the mutable append
 * channel (rendered as the addendum); mutating it leaves `systemPrompt` byte-for-byte intact.
 */
export interface PiBeforeAgentStartEvent {
  type: "before_agent_start";
  messageType: "user" | "custom";
  systemPrompt: string;
  /** Options Pi built the system prompt from; `appendSystemPrompt` is the mutable addendum channel. */
  systemPromptOptions?: { skills?: unknown; appendSystemPrompt?: string };
  prompt?: string;
  message?: {
    role?: string;
    customType?: string;
    content?: unknown;
    display?: boolean;
    details?: unknown;
    timestamp?: number;
  };
}

/** `context`: model messages before one LLM request; changes are request-local. */
export interface PiContextEvent {
  type: "context";
  messages: readonly PiContextMessage[];
}

/**
 * `context_with_system`: like `context`, but fires after every
 * `before_agent_start` handler, so `messages` is the full transcript
 * including the leading system message and a changed list never folds
 * mid-conversation system messages to the head. Pi's forced prompt
 * projection runs after this hook and replaces only system messages, so
 * non-system messages added here stay in place.
 */
export interface PiContextWithSystemEvent {
  type: "context_with_system";
  messages: readonly PiContextMessage[];
}

export type PiContextWithSystemResult = PiContextResult;

/** `turn_end`: one model turn (assistant reply plus its tool results) finished. */
export interface PiTurnEndEvent {
  type: "turn_end";
  message: PiContextMessage;
}

export interface PiContextResult {
  messages?: PiContextMessage[];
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
    /** Message time; identifies one completion event when it is delivered twice. */
    timestamp?: number;
  };
}

/** `tool_result` return value: `content` replaces what the parent model reads. */
export interface PiToolResultResult {
  content?: readonly unknown[];
}

/** `message_end` return value: the replacement must keep the message role. */
export interface PiMessageEndResult {
  message?: PiMessageEndEvent["message"];
}

export interface PiToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface PiBeforeAgentStartResult {
  systemPrompt?: string;
  /** Persist and display a custom message in this run (Pi adds it before the model answers). */
  message?: {
    customType: string;
    content: string | readonly unknown[];
    display: boolean;
    details?: unknown;
  };
}

export type PiToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

export interface PiToolNamespace {
  name: string;
  aliases?: readonly string[];
  description?: string;
  instructions?: string;
}

export interface PiToolInfo {
  name: string;
  description?: string;
  parameters?: unknown;
  exposure?: PiToolExposure;
  namespace?: PiToolNamespace;
}

/** What a custom tool hands back to the model (docs/extensions.md#custom-tools). */
export interface PiToolExecutionResult {
  content: readonly unknown[];
  details?: unknown;
  terminate?: boolean;
}

/** A custom tool registered with `pi.registerTool()`; `parameters` is plain JSON Schema. */
export interface PiToolDefinition {
  name: string;
  label?: string;
  description: string;
  /** How the model reaches the tool (`codemode` keeps it out of top-level declarations). */
  exposure?: PiToolExposure;
  /** Optional namespace grouping for codemode tool listing. */
  namespace?: PiToolNamespace;
  /** One-line entry in the default system prompt's `<tools>` section. */
  promptSnippet?: string;
  /** Bullets appended to `<rules>`; each one must name its tool. */
  promptGuidelines?: readonly string[];
  parameters: unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: PiContext,
  ): Promise<PiToolExecutionResult>;
}

/** Result of a session replacement (`switchSession`, `newSession`). */
export interface PiSessionReplacement {
  cancelled: boolean;
}

/**
 * Context bound to the replacement session. Only this object may be used for session-bound work
 * after a switch: the context captured before it is stale (docs/extensions.md, session replacement).
 */
export interface PiReplacedContext extends PiContext {
  sendUserMessage(content: string): Promise<void>;
}

export interface PiSessionSwitchOptions {
  withSession?: (ctx: PiReplacedContext) => Promise<void>;
}

/**
 * Context given to a command handler. `switchSession` exists only here, never in an event
 * handler's context.
 */
export interface PiCommandContext extends PiContext {
  switchSession(
    sessionPath: string,
    options?: PiSessionSwitchOptions,
  ): Promise<PiSessionReplacement>;
  newSession(
    options?: PiSessionSwitchOptions & { parentSession?: string },
  ): Promise<PiSessionReplacement>;
}

export interface PiCommandDefinition {
  description?: string;
  handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
}

/** The Pi extension API surface used by `install()`. */
export interface PiHost {
  on(
    event: "input",
    handler: (
      event: PiInputEvent,
      ctx: PiContext,
    ) => Promise<PiInputResult | undefined> | PiInputResult | undefined,
  ): () => void;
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
    event: "context",
    handler: (
      event: PiContextEvent,
      ctx: PiContext,
    ) => Promise<PiContextResult | undefined> | PiContextResult | undefined,
  ): () => void;
  on(
    event: "context_with_system",
    handler: (
      event: PiContextWithSystemEvent,
      ctx: PiContext,
    ) => Promise<PiContextWithSystemResult | undefined> | PiContextWithSystemResult | undefined,
  ): () => void;
  on(
    event: "turn_end",
    handler: (event: PiTurnEndEvent, ctx: PiContext) => Promise<void> | void,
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
    handler: (
      event: PiToolResultEvent,
      ctx: PiContext,
    ) => Promise<PiToolResultResult | undefined> | PiToolResultResult | undefined,
  ): () => void;
  on(
    event: "message_end",
    handler: (
      event: PiMessageEndEvent,
      ctx: PiContext,
    ) => Promise<PiMessageEndResult | undefined> | PiMessageEndResult | undefined,
  ): () => void;
  registerCommand(name: string, definition: PiCommandDefinition): void;
  registerTool(definition: PiToolDefinition): void;
  /** Bind a key; optional because not every host or fake exposes shortcuts. */
  /** Gentle Shell's session identity write (Pi `setSessionName`). */
  setSessionName?(name: string): void;
  registerShortcut?(
    shortcut: string,
    definition: { description: string; handler: (ctx: PiContext & { isIdle?(): boolean }) => void },
  ): void;
  /**
   * Submit a user message. With `expandPromptTemplates` a `/command` text runs the extension
   * command, which is how an `input` handler (whose context has no `switchSession`) reaches one.
   */
  sendUserMessage(content: string, options?: { expandPromptTemplates?: boolean }): void;
  getSettings(): unknown;
  getAllTools(): readonly PiToolInfo[];
  sendMessage(
    message: {
      customType: string;
      content: string;
      display: boolean;
      details?: unknown;
    },
    options?: { deliverAs?: "steer" | "followUp" | "nextTurn"; triggerTurn?: boolean },
  ): void;
  /**
   * Append a custom session entry (real `pi.appendEntry`). Optional so existing fakes keep
   * working; the ODD route uses it to register a worktree with Gentle Shell (`S10`).
   */
  appendEntry?(type: string, data: unknown): void;
  /**
   * Emit on the Pi event bus (real `pi.events.emit`). Optional for the same reason as
   * `appendEntry`; the ODD route signals a session-worktree registration change through it.
   */
  emit?(name: string, data: unknown): void;
}

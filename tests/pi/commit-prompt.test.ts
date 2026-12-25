import { describe, expect, it } from "vitest";
import prPublishExtension from "../../extensions/chained-pr.ts";
import {
  COMMIT_MESSAGE_MARKER_TYPE,
  COMMIT_MESSAGE_REMINDER_TYPE,
  loadCommitMessagePrompt,
  requestMessagePosition,
} from "../../lib/prompt/commit-message.ts";

type Handler = (event: never, ctx: unknown) => Promise<unknown> | unknown;
type SentMessage = { customType: string; content: string; display: boolean; details?: unknown };

const ctx = { cwd: process.cwd(), hasUI: false, ui: {}, sessionManager: {} };

function extensionHost(opts: { sendMessage?: unknown; appendEntry?: unknown } = {}) {
  const handlers = new Map<string, Handler[]>();
  const sent: Array<{ message: SentMessage; options?: unknown }> = [];
  const hasSendOption = Object.hasOwn(opts, "sendMessage");
  const sendMessage = hasSendOption
    ? opts.sendMessage
    : (message: SentMessage, options?: unknown) => {
        sent.push({ message, options });
      };
  const hasAppendOption = Object.hasOwn(opts, "appendEntry");
  prPublishExtension(
    {
      registerTool: () => {},
      sendMessage,
      ...(hasAppendOption ? { appendEntry: opts.appendEntry } : {}),
      on: (event: string, handler: Handler) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    } as never,
    { ghStackAvailable: true },
  );
  return { handlers, sent };
}

const system = { role: "system", content: "BASE PROMPT", timestamp: 1 };
const user = { role: "user", content: "hello", timestamp: 2 };

function contextHandler(handlers: Map<string, Handler[]>): Handler {
  const handler = handlers.get("context_with_system")?.[0];
  expect(handler).toBeTruthy();
  return handler as Handler;
}

function namedHandler(handlers: Map<string, Handler[]>, event: string): Handler {
  const handler = handlers.get(event)?.[0];
  if (handler === undefined) throw new Error(`missing ${event} handler`);
  return handler;
}

function fireContext(
  handler: Handler,
  messages: unknown,
  context: unknown = ctx,
): Promise<{ messages?: unknown[] } | undefined> {
  return Promise.resolve(
    handler({ type: "context_with_system", messages } as never, context),
  ) as Promise<{ messages?: unknown[] } | undefined>;
}

describe("commit format prompt reminder", () => {
  it("registers context_with_system, turn_end and session_start; no before_agent_start", () => {
    const { handlers } = extensionHost();
    expect(handlers.get("context_with_system")).toHaveLength(1);
    expect(handlers.get("turn_end")).toHaveLength(1);
    expect(handlers.get("session_start")).toHaveLength(1);
    expect(handlers.get("before_agent_start")).toBeUndefined();
  });

  it("appends one hidden reminder at the end of the first request and persists it once", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    const messages = [system, user];
    const result = await fireContext(handler, messages);

    expect(result?.messages).toHaveLength(3);
    const reminder = result?.messages?.[2] as Record<string, unknown>;
    expect(reminder.role).toBe("custom");
    expect(reminder.customType).toBe(COMMIT_MESSAGE_REMINDER_TYPE);
    expect(reminder.content).toBe(loadCommitMessagePrompt());
    expect(reminder.display).toBe(false);
    expect(reminder.details).toEqual({
      after: requestMessagePosition(user),
      at: reminder.timestamp,
    });
    expect(reminder.timestamp).toEqual(expect.any(Number));
    // System prompt is a message in the list and stays byte-for-byte untouched.
    expect(result?.messages?.[0]).toEqual(system);
    expect(messages).toEqual([system, user]);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.message).toEqual({
      customType: COMMIT_MESSAGE_REMINDER_TYPE,
      content: loadCommitMessagePrompt(),
      display: false,
      details: reminder.details,
    });
    expect(sent[0]?.options).toEqual({ triggerTurn: false });
  });

  it("appends after any other trailing custom messages", async () => {
    const { handlers } = extensionHost();
    const other = {
      role: "custom",
      customType: "other",
      content: "x",
      display: false,
      timestamp: 3,
    };
    const result = await fireContext(contextHandler(handlers), [system, user, other]);
    expect(result?.messages).toHaveLength(4);
    expect(result?.messages?.[2]).toEqual(other);
    const reminder = result?.messages?.[3] as { details?: { after?: string } };
    expect(reminder.details?.after).toBe(requestMessagePosition(other));
  });

  it("reuses the pending trailing copy within a turn: one copy, sendMessage once", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    const first = await fireContext(handler, [system, user]);
    const second = await fireContext(handler, [system, user]);
    expect(first?.messages?.[2]).toEqual(second?.messages?.[2]);
    expect(second?.messages).toHaveLength(3);
    expect(sent).toHaveLength(1);
  });

  it("turn_end clears the pending copy but keeps the reminder unique for the session", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    await fireContext(handler, [system, user]);
    const turnEnd = handlers.get("turn_end")?.[0] as Handler;
    await turnEnd({ type: "turn_end", message: { role: "assistant" } } as never, ctx);
    const again = await fireContext(handler, [system, user]);
    expect(again).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("places a persisted reminder back after its predecessor and adds no duplicate", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    const first = await fireContext(handler, [system, user]);
    const reminder = first?.messages?.[2] as Record<string, unknown>;
    // Pi persists the saved copy only at turn end, after the assistant reply.
    const persisted = { ...reminder, timestamp: 9999 };
    const assistant = { role: "assistant", content: "reply", timestamp: 3 };
    const result = await fireContext(handler, [system, user, assistant, persisted]);
    expect(result?.messages).toEqual([system, user, reminder, assistant]);
    expect(
      (result?.messages ?? []).filter(
        (m) => (m as { customType?: string }).customType === COMMIT_MESSAGE_REMINDER_TYPE,
      ),
    ).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("is a no-op when the reminder is already placed", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    const first = await fireContext(handler, [system, user]);
    const reminder = first?.messages?.[2];
    const result = await fireContext(handler, [system, user, reminder]);
    expect(result).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("adds the reminder again in a new session (state resets on session_start)", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    await fireContext(handler, [system, user]);
    const sessionStart = handlers.get("session_start")?.[0] as Handler;
    await sessionStart({ type: "session_start", reason: "new" } as never, ctx);
    // A new session's transcript carries no persisted reminder.
    const result = await fireContext(handler, [system, user]);
    expect(result?.messages).toHaveLength(3);
    expect(sent).toHaveLength(2);
  });

  it("does not resend after resuming a session that already received the reminder", async () => {
    const { handlers, sent } = extensionHost();
    const handler = contextHandler(handlers);
    await fireContext(handler, [system, user]);
    await namedHandler(handlers, "turn_end")({ type: "turn_end", message: system } as never, ctx);
    await namedHandler(handlers, "session_start")(
      { type: "session_start", reason: "resume" } as never,
      ctx,
    );
    expect(await fireContext(handler, [system, user])).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("reuses the same-turn reminder after writing the durable marker", async () => {
    const entries: unknown[] = [];
    const sessionContext = { ...ctx, sessionManager: { getEntries: () => entries } };
    const { handlers, sent } = extensionHost({
      appendEntry: (customType: string, data?: unknown) => {
        entries.push({ type: "custom", customType, data });
      },
    });
    const handler = contextHandler(handlers);
    const first = await fireContext(handler, [system, user], sessionContext);
    expect(first?.messages).toHaveLength(3);
    expect(await fireContext(handler, [system, user], sessionContext)).toEqual(first);
    expect(entries).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("does not resend on a fresh extension instance resuming the same session after its first save failed", async () => {
    const entries: unknown[] = [];
    const appendEntry = (type: string, data?: unknown) => {
      entries.push({ type: "custom", customType: type, data });
    };
    const sessionContext = { ...ctx, sessionManager: { getEntries: () => entries } };
    const first = extensionHost({
      sendMessage: () => {
        throw new Error("no save");
      },
      appendEntry,
    });
    const firstResult = await fireContext(
      contextHandler(first.handlers),
      [system, user],
      sessionContext,
    );
    expect(firstResult?.messages).toHaveLength(3);
    expect(entries).toHaveLength(1);
    expect((entries[0] as { customType?: unknown }).customType).toBe(COMMIT_MESSAGE_MARKER_TYPE);

    const second = extensionHost({ appendEntry });
    await namedHandler(second.handlers, "session_start")(
      { type: "session_start", reason: "resume" } as never,
      sessionContext,
    );
    expect(
      await fireContext(contextHandler(second.handlers), [system, user], sessionContext),
    ).toBeUndefined();
    expect(second.sent).toHaveLength(0);
  });

  it("fails open without throwing when sendMessage is unavailable or throws", async () => {
    const noSend = extensionHost({ sendMessage: undefined });
    const result = await fireContext(contextHandler(noSend.handlers), [system, user]);
    expect(result?.messages).toHaveLength(3);

    const throwing = extensionHost({
      sendMessage: () => {
        throw new Error("no host");
      },
    });
    const result2 = await fireContext(contextHandler(throwing.handlers), [system, user]);
    expect(result2?.messages).toHaveLength(3);
    expect((result2?.messages?.[2] as { content?: unknown } | undefined)?.content).toBe(
      loadCommitMessagePrompt(),
    );
  });

  it("fails open without throwing when the event has no messages array", async () => {
    const { handlers, sent } = extensionHost();
    await expect(fireContext(contextHandler(handlers), undefined)).resolves.toBeUndefined();
    await expect(fireContext(contextHandler(handlers), null)).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
  });
});

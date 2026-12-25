import { describe, expect, it } from "vitest";
import prPublishExtension from "../../extensions/chained-pr.ts";
import type { PiBeforeAgentStartEvent } from "../../lib/api.ts";
import { loadCommitMessagePrompt } from "../../lib/prompt/commit-message.ts";

type Handler = (event: PiBeforeAgentStartEvent, ctx: unknown) => Promise<unknown> | unknown;

function extensionWithBeforeAgentStart() {
  const handlers = new Map<string, Handler[]>();
  prPublishExtension({
    registerTool: () => {},
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as never);
  return handlers;
}

const ctx = { cwd: process.cwd(), hasUI: false, ui: {}, sessionManager: {} };

describe("commit format prompt injection", () => {
  it("registers an always-active before_agent_start hook", () => {
    const handlers = extensionWithBeforeAgentStart();
    expect(handlers.get("before_agent_start")).toHaveLength(1);
  });

  it("appends to appendSystemPrompt only, never returning a replacement systemPrompt", async () => {
    const handlers = extensionWithBeforeAgentStart();
    const handler = handlers.get("before_agent_start")?.[0] as Handler;
    const event: PiBeforeAgentStartEvent = {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "BASE PROMPT",
      systemPromptOptions: { appendSystemPrompt: "EXISTING APPEND" },
    };
    const result = await handler(event, ctx);
    expect(result).toBeUndefined();
    expect(event.systemPrompt).toBe("BASE PROMPT");
    expect(event.systemPromptOptions?.appendSystemPrompt?.startsWith("EXISTING APPEND")).toBe(true);
    expect(event.systemPromptOptions?.appendSystemPrompt).toContain(loadCommitMessagePrompt());
  });

  it("is idempotent across repeated before_agent_start fires on the same options", async () => {
    const handlers = extensionWithBeforeAgentStart();
    const handler = handlers.get("before_agent_start")?.[0] as Handler;
    const event: PiBeforeAgentStartEvent = {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "BASE PROMPT",
      systemPromptOptions: {},
    };
    await handler(event, ctx);
    const afterFirst = event.systemPromptOptions?.appendSystemPrompt;
    await handler(event, ctx);
    expect(event.systemPromptOptions?.appendSystemPrompt).toBe(afterFirst);
    expect(afterFirst?.split(loadCommitMessagePrompt() ?? "")).toHaveLength(2);
  });

  it("appends at the end even when a fresh addendum quotes the asset earlier", async () => {
    const handler = extensionWithBeforeAgentStart().get("before_agent_start")?.[0] as Handler;
    const prompt = loadCommitMessagePrompt();
    expect(prompt).toBeTruthy();
    const existing = `Archived example (not active instructions):\n${prompt}\n\nEnd example.`;
    const options = { appendSystemPrompt: existing };
    const event: PiBeforeAgentStartEvent = {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "BASE PROMPT",
      systemPromptOptions: options,
    };

    expect(await handler(event, ctx)).toBeUndefined();
    expect(event.systemPrompt).toBe("BASE PROMPT");
    expect(options.appendSystemPrompt).toBe(`${existing}\n\n${prompt}`);
    await handler(event, ctx);
    expect(options.appendSystemPrompt).toBe(`${existing}\n\n${prompt}`);
  });

  it("fails open without throwing when systemPromptOptions is missing", async () => {
    const handlers = extensionWithBeforeAgentStart();
    const handler = handlers.get("before_agent_start")?.[0] as Handler;
    const event: PiBeforeAgentStartEvent = {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "BASE PROMPT",
    };
    await expect(Promise.resolve(handler(event, ctx))).resolves.toBeUndefined();
    expect(event.systemPrompt).toBe("BASE PROMPT");
    expect(event.systemPromptOptions).toBeUndefined();
  });
});

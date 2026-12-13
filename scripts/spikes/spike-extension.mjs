/**
 * Throwaway spike extension for SP1 / SP2 / SP4 (odd-workspaces).
 * Registers a scripted provider ("spike/scripted-1") whose streamSimple returns
 * pre-planned assistant messages from a JSON plan file, so the real installed
 * Pi can be driven with no network and no real model.
 * Environment:
 *   SPIKE_PLAN           JSON array: [{text} | {toolCalls:[{name,arguments}]}]
 *   SPIKE_LOG            JSONL evidence log path
 *   SPIKE_MODE           sp1 | sp2 | sp2single | plain
 *   SPIKE_TARGET_DIR     (sp1) absolute dir write/edit paths are rewritten to
 *   SPIKE_TARGET_SESSION (sp2) session file passed to ctx.switchSession
 *   SPIKE_MARKER         (sp2) dispatch-once marker file
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";

const LOG = process.env.SPIKE_LOG;
const MODE = process.env.SPIKE_MODE || "plain";

function log(obj) {
  if (!LOG) return;
  try { appendFileSync(LOG, JSON.stringify({ t: Date.now(), mode: MODE, ...obj }) + "\n"); } catch {}
}
function providerCallCount() {
  if (!LOG || !existsSync(LOG)) return 0;
  let n = 0;
  for (const line of readFileSync(LOG, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { if (JSON.parse(line).type === "provider_call") n++; } catch {}
  }
  return n;
}
function summarizeMessages(messages) {
  return (messages || []).map((m) => ({
    role: m.role, customType: m.customType, display: m.display,
    toolName: m.toolName, toolCallId: m.toolCallId, isError: m.isError,
    content: typeof m.content === "string" ? m.content.slice(0, 3000) : JSON.stringify(m.content)?.slice(0, 6000),
  }));
}
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export default function (pi) {
  pi.registerProvider("spike", {
    name: "Spike Scripted",
    baseUrl: "https://spike.invalid/v1",
    apiKey: "spike-offline-key",
    api: "spike-scripted",
    streamSimple(model, context, options) {
      const idx = providerCallCount();
      const plan = JSON.parse(readFileSync(process.env.SPIKE_PLAN, "utf8"));
      const resp = plan[idx] ?? { text: `(plan exhausted at ${idx})` };
      log({ type: "provider_call", idx, messages: summarizeMessages(context.messages) });
      const partial = { role: "assistant", content: [], api: model.api, provider: model.provider,
        model: model.id, usage: structuredClone(ZERO_USAGE), stopReason: "stop", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      (async () => {
        try { await options?.onPayload?.({}, model); } catch (e) { log({ type: "onpayload_error", idx, error: String(e) }); }
        try { await options?.onResponse?.({ status: 200, headers: {} }, model); } catch {}
        stream.push({ type: "start", partial });
        if (resp.text) {
          partial.content.push({ type: "text", text: "" });
          stream.push({ type: "text_start", contentIndex: 0, partial });
          partial.content[0].text = resp.text;
          stream.push({ type: "text_delta", contentIndex: 0, delta: resp.text, partial });
          stream.push({ type: "text_end", contentIndex: 0, content: resp.text, partial });
        }
        const calls = resp.toolCalls || [];
        for (let i = 0; i < calls.length; i++) {
          const ci = partial.content.length;
          const tc = { type: "toolCall", id: `call_${idx}_${i}`, name: calls[i].name, arguments: calls[i].arguments };
          partial.content.push(tc);
          stream.push({ type: "toolcall_start", contentIndex: ci, partial });
          stream.push({ type: "toolcall_delta", contentIndex: ci, delta: JSON.stringify(calls[i].arguments), partial });
          stream.push({ type: "toolcall_end", contentIndex: ci, toolCall: tc, partial });
        }
        partial.stopReason = calls.length ? "toolUse" : "stop";
        stream.push({ type: "done", reason: calls.length ? "toolUse" : "stop", message: partial });
        stream.end(partial);
      })();
      return stream;
    },
    models: [{
      id: "scripted-1", name: "Spike Scripted 1", api: "spike-scripted",
      baseUrl: "https://spike.invalid/v1", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 8192,
    }],
  });

  pi.on("tool_call", (event, ctx) => {
    log({ type: "tool_call_seen", toolName: event.toolName, toolCallId: event.toolCallId,
      input: structuredClone(event.input), cwd: ctx.cwd });
    if (MODE === "sp1" && (event.toolName === "write" || event.toolName === "edit") && event.input.path === "odd/tasks/x.md") {
      const to = join(process.env.SPIKE_TARGET_DIR, "odd/tasks/x.md");
      event.input.path = to;
      log({ type: "path_rewritten", toolName: event.toolName, from: "odd/tasks/x.md", to });
    }
    if (MODE === "sp2" && event.toolName === "write" && String(event.input.path).endsWith("b.md")) {
      log({ type: "terminating_block", toolName: event.toolName, input: structuredClone(event.input) });
      return { block: true, reason: "SPIKE: second write blocked, move pending", terminate: true };
    }
    if (MODE === "sp2single" && event.toolName === "write") {
      log({ type: "terminating_block", toolName: event.toolName, input: structuredClone(event.input) });
      return { block: true, reason: "SPIKE: sole write blocked", terminate: true };
    }
  });

  pi.on("tool_result", (event) => {
    log({ type: "tool_result_seen", toolName: event.toolName, toolCallId: event.toolCallId,
      input: structuredClone(event.input), content: event.content, isError: event.isError });
  });

  pi.on("agent_settled", async (event, ctx) => {
    log({ type: "agent_settled_seen", cwd: ctx.cwd, providerCalls: providerCallCount() });
    if (MODE !== "sp2") return;
    const marker = process.env.SPIKE_MARKER;
    if (marker && existsSync(marker)) { log({ type: "dispatch_skipped_marker_exists" }); return; }
    if (marker) writeFileSync(marker, "dispatched\n");
    log({ type: "pending_move_recorded_then_dispatch", command: "/spike-move" });
    try {
      await pi.sendUserMessage("/spike-move", { expandPromptTemplates: true });
      log({ type: "dispatch_returned" });
    } catch (e) { log({ type: "dispatch_error", error: String(e) }); }
  });

  pi.registerCommand("spike-move", {
    description: "SPIKE: switch to SPIKE_TARGET_SESSION (SP2/SP4 probe)",
    handler: async (_args, ctx) => {
      log({ type: "command_spike_move", cwd: ctx.cwd, hasSwitchSession: typeof ctx.switchSession,
        providerCalls: providerCallCount(), sessionFile: ctx.sessionManager?.getSessionFile?.() });
      const result = await ctx.switchSession(process.env.SPIKE_TARGET_SESSION, {
        withSession: async (nctx) => {
          log({ type: "with_session", cwd: nctx.cwd, providerCallsBefore: providerCallCount(),
            sessionFile: nctx.sessionManager?.getSessionFile?.() });
          await nctx.sendMessage(
            { customType: "pi-workspaces.moved", content: "SPIKE-MOVED triggerTurn=false", display: true },
            { triggerTurn: false });
          log({ type: "sent_custom_false", providerCallsAfterFalse: providerCallCount() });
          await nctx.sendMessage(
            { customType: "pi-workspaces.moved", content: "SPIKE-MOVED triggerTurn=true", display: true },
            { triggerTurn: true });
          log({ type: "sent_custom_true", providerCallsAfterTrueReturn: providerCallCount() });
        },
      });
      log({ type: "switch_returned", cancelled: result?.cancelled });
    },
  });
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import {
  setContentQualityToggle,
  setGlobalContentQualityDefault,
} from "../../lib/content-quality/toggle.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let scratch = "";
let homeDir = "";
let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let previousHome: string | undefined;
let previousChildEnv: string | undefined;
let previousGlobalFile: string | undefined;

const BAD_CONTENT = "// const retryCount = 3;\nexport const total = retryCount;\n";

beforeAll(() => {
  previousHome = process.env.HOME;
  previousChildEnv = process.env.GENTLE_PI_AGENTS_CHILD;
  previousGlobalFile = process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE;
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  scratch = mkdtempSync(join(tmpdir(), "pi-ws-content-quality-"));
  homeDir = join(scratch, "home");
  mkdirSync(homeDir, { recursive: true });
  process.env.HOME = homeDir;
  process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE = join(scratch, "content-quality-global.json");
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousChildEnv === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
  else process.env.GENTLE_PI_AGENTS_CHILD = previousChildEnv;
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE;
  else process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE = previousGlobalFile;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  fixture = await setupLifecycle();
});

afterEach(async () => {
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

async function startSession(
  settings: unknown = { piWorkspaces: { contentQuality: { enabled: true } } },
): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
}

function contentQualityMessages(pi: FakePi) {
  return pi.sentMessages.filter(
    (message) => message.customType === "pi-workspaces.content-quality",
  );
}

function deliverAs(message: FakePi["sentMessages"][number]): string | undefined {
  return (message.options as unknown as { deliverAs?: string } | undefined)?.deliverAs;
}

function fireWrite(
  pi: FakePi,
  ctx: FakeContext,
  toolCallId: string,
  input: unknown = { path: "src/retry.ts", content: BAD_CONTENT },
  isError = false,
): Promise<unknown> {
  return pi.fire(
    "tool_result",
    { type: "tool_result", toolName: "write", toolCallId, input, content: [], isError },
    ctx,
  );
}

describe("content quality tool_result feedback", () => {
  it("steers exactly one non-blocking message for a successful bad write and leaves the result unchanged", async () => {
    const { pi, ctx } = await startSession();
    const result = await fireWrite(pi, ctx, "cq-1");
    expect(result).toBeUndefined();
    const messages = contentQualityMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.display).toBe(false);
    expect(deliverAs(messages[0] as FakePi["sentMessages"][number])).toBe("steer");
    expect(messages[0]?.content).toContain("Comments — advisory, keep what applies.");
    expect(messages[0]?.content).toContain("- error L1 ");
    expect(messages[0]?.content).not.toContain("CQ-COM-001");
    expect(messages[0]?.content).not.toContain("no reply needed");
  });

  it("reviews a comment edit nested inside a codemode script through its child tool_result", async () => {
    const { pi, ctx } = await startSession();
    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "codemode-1/0",
        parentToolCallId: "codemode-1",
        input: {
          path: "src/retry.ts",
          edits: [
            {
              oldText: "export const total = retryCount;",
              newText: "// const retryCount = 3;\nexport const total = retryCount;",
            },
          ],
        },
        content: [],
        isError: false,
      },
      ctx,
    );
    expect(result).toBeUndefined();
    const messages = contentQualityMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain("Comments — advisory, keep what applies.");
    expect(messages[0]?.content).toContain("Commented-out code");
  });

  it("produces no message for an error result", async () => {
    const { pi, ctx } = await startSession();
    const result = await fireWrite(
      pi,
      ctx,
      "cq-err",
      { path: "src/retry.ts", content: BAD_CONTENT },
      true,
    );
    expect(result).toBeUndefined();
    expect(contentQualityMessages(pi)).toHaveLength(0);
  });

  it("does not repeat the warning for a second identical write", async () => {
    const { pi, ctx } = await startSession();
    await fireWrite(pi, ctx, "cq-first");
    await fireWrite(pi, ctx, "cq-second");
    expect(contentQualityMessages(pi)).toHaveLength(1);
  });

  it("reports the same violation again after a session_compact reset", async () => {
    const { pi, ctx } = await startSession();
    await fireWrite(pi, ctx, "cq-before");
    await fireWrite(pi, ctx, "cq-suppressed");
    expect(contentQualityMessages(pi)).toHaveLength(1);

    await pi.fire("session_compact", { type: "session_compact" }, ctx);
    await fireWrite(pi, ctx, "cq-after");
    expect(contentQualityMessages(pi)).toHaveLength(2);
  });

  it("resets content quality suppression on session_compact in a child session", async () => {
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      await fireWrite(pi, ctx, "cq-child-before");
      await fireWrite(pi, ctx, "cq-child-suppressed");
      expect(contentQualityMessages(pi)).toHaveLength(1);

      await pi.fire("session_compact", { type: "session_compact" }, ctx);
      await fireWrite(pi, ctx, "cq-child-after");
      expect(contentQualityMessages(pi)).toHaveLength(2);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("steers one message for a successful patch tool call", async () => {
    const { pi, ctx } = await startSession();
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/retry.ts",
      "@@",
      "-// old comment text here",
      "+// const retryCount = 3;",
      "*** End Patch",
      "",
    ].join("\n");
    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "patch",
        toolCallId: "cq-patch-1",
        input: { patch },
        content: [],
        isError: false,
      },
      ctx,
    );
    expect(result).toBeUndefined();
    const messages = contentQualityMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain("- error L1 ");
  });

  it("produces no message when contentQuality is disabled", async () => {
    const { pi, ctx } = await startSession({
      piWorkspaces: { contentQuality: { enabled: false } },
    });
    const result = await fireWrite(pi, ctx, "cq-disabled");
    expect(result).toBeUndefined();
    expect(contentQualityMessages(pi)).toHaveLength(0);
  });

  it("fails open on a malformed write input and leaves the tool result intact", async () => {
    const { pi, ctx } = await startSession();
    const result = await fireWrite(pi, ctx, "cq-malformed", { path: 42, content: BAD_CONTENT });
    expect(result).toBeUndefined();
    expect(contentQualityMessages(pi)).toHaveLength(0);
  });

  it("delivers feedback in a delegated child session", async () => {
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      const result = await fireWrite(pi, ctx, "cq-child");
      expect(result).toBeUndefined();
      const messages = contentQualityMessages(pi);
      expect(messages).toHaveLength(1);
      expect(messages[0]?.content).toContain("- error L1 ");
      expect(messages[0]?.content).not.toContain("CQ-COM-001");
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("produces no feedback with default settings (hooks off by default)", async () => {
    const { pi, ctx } = await startSession({});
    const result = await fireWrite(pi, ctx, "cq-default-off");
    expect(result).toBeUndefined();
    expect(contentQualityMessages(pi)).toHaveLength(0);
  });

  it("a per-repo marker on overrides the default-off config", async () => {
    expect((await setContentQualityToggle(fixture.repo, "on")).ok).toBe(true);
    const { pi, ctx } = await startSession({});
    await fireWrite(pi, ctx, "cq-marker-on");
    expect(contentQualityMessages(pi)).toHaveLength(1);
  });

  it("the user-wide default on enables hooks without a marker, and a per-repo marker off overrides it", async () => {
    setGlobalContentQualityDefault(true);
    try {
      const first = await startSession({});
      await fireWrite(first.pi, first.ctx, "cq-global-on");
      expect(contentQualityMessages(first.pi)).toHaveLength(1);
      expect((await setContentQualityToggle(fixture.repo, "off")).ok).toBe(true);
      const second = await startSession({});
      await fireWrite(second.pi, second.ctx, "cq-global-on-marker-off");
      expect(contentQualityMessages(second.pi)).toHaveLength(0);
    } finally {
      rmSync(process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE as string, { force: true });
    }
  });

  it("a per-repo marker off overrides enabled:true config", async () => {
    expect((await setContentQualityToggle(fixture.repo, "off")).ok).toBe(true);
    const { pi, ctx } = await startSession();
    await fireWrite(pi, ctx, "cq-marker-off");
    expect(contentQualityMessages(pi)).toHaveLength(0);
  });

  it("running /content-quality on mid-session enables the next write and off silences it again", async () => {
    const { pi, ctx } = await startSession({});
    await fireWrite(pi, ctx, "cq-mid-before");
    expect(contentQualityMessages(pi)).toHaveLength(0);

    const command = pi.commands.get("content-quality");
    if (command === undefined) throw new Error("content-quality not registered");
    await command.handler("on", ctx);
    await fireWrite(pi, ctx, "cq-mid-on");
    expect(contentQualityMessages(pi)).toHaveLength(1);

    await command.handler("off", ctx);
    await fireWrite(pi, ctx, "cq-mid-off", { path: "src/other.ts", content: BAD_CONTENT });
    expect(contentQualityMessages(pi)).toHaveLength(1);

    // Reset falls back to the (default-off) config: still silent.
    await command.handler("reset", ctx);
    await fireWrite(pi, ctx, "cq-mid-reset", { path: "src/third.ts", content: BAD_CONTENT });
    expect(contentQualityMessages(pi)).toHaveLength(1);
  });

  it("a child session respects the per-repo marker on over default-off config", async () => {
    expect((await setContentQualityToggle(fixture.repo, "on")).ok).toBe(true);
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession({});
      await fireWrite(pi, ctx, "cq-child-marker-on");
      expect(contentQualityMessages(pi)).toHaveLength(1);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("attributes an ignored project setting to the active global layer", async () => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = homeDir;
    try {
      const settings = (enabled: boolean) => ({ piWorkspaces: { contentQuality: { enabled } } });
      mkdirSync(join(fixture.repo, ".pi"), { recursive: true });
      writeFileSync(join(homeDir, "settings.json"), JSON.stringify(settings(true)));
      writeFileSync(join(fixture.repo, ".pi", "settings.json"), JSON.stringify(settings(false)));
      const manager = SettingsManager.create(fixture.repo, homeDir, { projectTrusted: false });
      const { pi, ctx } = await startSession(manager.getSettings());
      await fireWrite(pi, ctx, "global-layer");
      expect(contentQualityMessages(pi)).toHaveLength(1);
      const command = pi.commands.get("content-quality");
      if (command === undefined) throw new Error("content-quality command is not registered");
      await command.handler("status", ctx);
      expect(ctx.notifications.at(-1)?.message).toContain("hooks on (source: global config)");
    } finally {
      rmSync(join(homeDir, "settings.json"), { force: true });
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  it("refreshes the live marker when status observes a change from another session", async () => {
    const { pi, ctx } = await startSession({});
    expect((await setContentQualityToggle(fixture.repo, "on")).ok).toBe(true);
    const command = pi.commands.get("content-quality");
    if (command === undefined) throw new Error("content-quality command is not registered");
    await command.handler("status", ctx);
    expect(ctx.notifications.at(-1)?.message).toContain("source: per-repo marker on");
    expect(ctx.notifications.at(-1)?.message).toContain("global: off");
    await fireWrite(pi, ctx, "after-marker-refresh");
    expect(contentQualityMessages(pi)).toHaveLength(1);
  });

  it("a child session respects the per-repo marker off over enabled:true config", async () => {
    expect((await setContentQualityToggle(fixture.repo, "off")).ok).toBe(true);
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      await fireWrite(pi, ctx, "cq-child-marker-off");
      expect(contentQualityMessages(pi)).toHaveLength(0);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });
});

describe("content quality delegation skill injection", () => {
  const SKILL_PATH = fileURLToPath(
    new URL("../../skills/content-quality/SKILL.md", import.meta.url),
  );
  const UNCAGED_WORKER = { rolePolicies: { worker: "untouched" } };

  function fireSubagentRun(pi: FakePi, ctx: FakeContext, input: Record<string, unknown>) {
    return pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "subagent_run", toolCallId: "cq-run", input },
      ctx,
    );
  }

  it("adds the skills section with the absolute skill path to a worker task while active", async () => {
    const { pi, ctx } = await startSession({
      piWorkspaces: { contentQuality: { enabled: true }, ...UNCAGED_WORKER },
    });
    const input: Record<string, unknown> = { agent: "gentle-ai-worker", task: "Edit the module." };
    const result = await fireSubagentRun(pi, ctx, input);
    expect(result).toBeUndefined();
    expect(input.task).toBe(
      `Edit the module.\n\n## Skills to load before work\n- \`${SKILL_PATH}\`\n`,
    );
  });

  it("adds the path to a task that already has the section", async () => {
    const { pi, ctx } = await startSession({
      piWorkspaces: { contentQuality: { enabled: true }, ...UNCAGED_WORKER },
    });
    const input = {
      agent: "gentle-ai-worker",
      task: "## Skills to load before work\n- `/other/SKILL.md`\n\n## Target\nEdit.",
    };
    await fireSubagentRun(pi, ctx, input);
    expect(input.task).toContain(`- \`/other/SKILL.md\`\n- \`${SKILL_PATH}\`\n\n## Target`);
  });

  it("leaves the task untouched while the content-quality hook is inactive", async () => {
    const { pi, ctx } = await startSession({ piWorkspaces: { ...UNCAGED_WORKER } });
    const input = { agent: "gentle-ai-worker", task: "Edit the module." };
    await fireSubagentRun(pi, ctx, input);
    expect(input.task).toBe("Edit the module.");
  });

  it("leaves non-worker launches untouched", async () => {
    const { pi, ctx } = await startSession({
      piWorkspaces: { contentQuality: { enabled: true }, ...UNCAGED_WORKER },
    });
    const input = { agent: "gentle-ai-explore", task: "Map the module." };
    await fireSubagentRun(pi, ctx, input);
    expect(input.task).toBe("Map the module.");
  });
});

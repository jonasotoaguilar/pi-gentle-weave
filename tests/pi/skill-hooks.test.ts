import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let scratch = "";
let hooksFile = "";
let previousHooksFile: string | undefined;
let previousChildEnv: string | undefined;
let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;

beforeAll(() => {
  previousHooksFile = process.env.PI_WORKSPACES_HOOKS_FILE;
  previousChildEnv = process.env.GENTLE_PI_AGENTS_CHILD;
  // These tests drive a parent session (the child case sets the flag itself); a delegated
  // worker running the suite would otherwise inherit it and skip every hook.
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  scratch = mkdtempSync(join(tmpdir(), "pi-ws-skill-hooks-"));
  hooksFile = join(scratch, ".agents", "hooks.json");
  process.env.PI_WORKSPACES_HOOKS_FILE = hooksFile;
});

afterAll(() => {
  if (previousHooksFile === undefined) delete process.env.PI_WORKSPACES_HOOKS_FILE;
  else process.env.PI_WORKSPACES_HOOKS_FILE = previousHooksFile;
  if (previousChildEnv === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
  else process.env.GENTLE_PI_AGENTS_CHILD = previousChildEnv;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  fixture = await setupLifecycle();
  rmSync(hooksFile, { force: true });
});

afterEach(async () => {
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

interface SkillFixture {
  name: string;
  filePath: string;
  baseDir: string;
}

function makeSkill(name: string, manifest?: unknown): SkillFixture {
  const baseDir = join(scratch, "skills", name);
  mkdirSync(baseDir, { recursive: true });
  const filePath = join(baseDir, "SKILL.md");
  writeFileSync(filePath, `# ${name}\n`);
  if (manifest !== undefined) {
    mkdirSync(join(baseDir, "hooks"), { recursive: true });
    writeFileSync(join(baseDir, "hooks", "triggers.json"), `${JSON.stringify(manifest)}\n`);
  }
  return { name, filePath, baseDir };
}

async function startSession(): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi();
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
}

function beforeStart(
  pi: FakePi,
  ctx: FakeContext,
  skills: SkillFixture[],
  prompt: string,
): Promise<unknown> {
  return pi.fire(
    "before_agent_start",
    {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "",
      prompt,
      systemPromptOptions: { skills },
    },
    ctx,
  );
}

function skillHookMessages(pi: FakePi) {
  return pi.sentMessages.filter((message) => message.customType === "pi-workspaces.skill-hook");
}

function deliverAs(message: FakePi["sentMessages"][number]): string | undefined {
  return (message.options as unknown as { deliverAs?: string } | undefined)?.deliverAs;
}

function readCatalog(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(hooksFile, "utf8")) as Record<string, Record<string, unknown>>;
}

describe("skill hook catalog wiring", () => {
  it("creates the catalog from loaded skills and steers on a prompt match", async () => {
    const alpha = makeSkill("alpha", {
      prompt: ["rocket launch"],
      bash: [
        { when: "before", match: ["git push"] },
        { when: "after", match: ["gh pr create"] },
      ],
      read: [{ when: "after", match: ["**/*.md"] }],
    });
    const beta = makeSkill("beta");
    const { pi, ctx } = await startSession();

    await beforeStart(pi, ctx, [alpha, beta], "please rocket launch today");

    expect(existsSync(hooksFile)).toBe(true);
    const text = readFileSync(hooksFile, "utf8");
    expect(text.startsWith('{\n  "alpha"')).toBe(true);
    expect(text.endsWith("}\n")).toBe(true);
    const catalog = readCatalog();
    expect(catalog["alpha"]).toEqual({
      enabled: true,
      path: alpha.filePath,
      prompt: ["rocket launch"],
      pretool: { bash: ["git push"] },
      posttool: { bash: ["gh pr create"], read: ["**/*.md"] },
    });
    expect(catalog["beta"]).toEqual({
      enabled: true,
      path: beta.filePath,
      prompt: [],
      pretool: {},
      posttool: {},
    });
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(`Read and follow the skill \`alpha\`: \`${alpha.filePath}\``);
    expect(messages[0]?.display).toBe(true);
    expect(deliverAs(messages[0] as FakePi["sentMessages"][number])).toBe("steer");

    // No fresh skills on a later turn: the catalog is not rewritten.
    rmSync(hooksFile, { force: true });
    await beforeStart(pi, ctx, [alpha, beta], "unrelated words");
    expect(existsSync(hooksFile)).toBe(false);
  });

  it("keeps hand-added hooks and enabled:false through the update, and only the enabled one fires", async () => {
    const manual = makeSkill("manual-skill");
    const off = makeSkill("off-skill", {
      prompt: ["off phrase"],
      bash: [{ when: "before", match: ["off-tool"] }],
    });
    mkdirSync(dirname(hooksFile), { recursive: true });
    writeFileSync(
      hooksFile,
      `${JSON.stringify(
        {
          "manual-skill": {
            enabled: true,
            path: manual.filePath,
            prompt: ["manual phrase"],
            pretool: { bash: ["manual-tool"] },
            posttool: {},
          },
          "off-skill": {
            enabled: false,
            path: off.filePath,
            prompt: ["off phrase"],
            pretool: { bash: ["off-tool"] },
            posttool: {},
          },
        },
        null,
        2,
      )}\n`,
    );
    const { pi, ctx } = await startSession();

    await beforeStart(pi, ctx, [manual, off], "manual phrase plus off phrase");

    const catalog = readCatalog();
    expect(catalog["manual-skill"]).toMatchObject({
      enabled: true,
      prompt: ["manual phrase"],
      pretool: { bash: ["manual-tool"] },
    });
    expect(catalog["off-skill"]?.["enabled"]).toBe(false);
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(
      `Read and follow the skill \`manual-skill\`: \`${manual.filePath}\``,
    );
    const offCall = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "bash", toolCallId: "off-1", input: { command: "off-tool" } },
      ctx,
    );
    expect(offCall).toBeUndefined();
  });

  it("resets the skill-trigger session on compaction so a hook fires again", async () => {
    const gate = makeSkill("gate", { bash: [{ when: "before", match: ["release-it"] }] });
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [gate], "hello");
    const call = (id: string) =>
      pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "bash", toolCallId: id, input: { command: "release-it" } },
        ctx,
      );
    const refusal = {
      block: true,
      reason: `Read and follow the skill \`gate\`: \`${gate.filePath}\``,
    };
    expect(await call("gate-1")).toEqual(refusal);
    expect(await call("gate-2")).toBeUndefined();
    await pi.fire("session_compact", { type: "session_compact" }, ctx);
    await beforeStart(pi, ctx, [gate], "hello again");
    expect(await call("gate-3")).toEqual(refusal);
    expect(await call("gate-4")).toBeUndefined();
  });

  it("leaves an invalid JSON catalog byte-untouched and contributes no triggers", async () => {
    const skill = makeSkill("broken", { prompt: ["broken phrase"] });
    mkdirSync(dirname(hooksFile), { recursive: true });
    writeFileSync(hooksFile, "{not json");
    const { pi, ctx } = await startSession();

    await beforeStart(pi, ctx, [skill], "broken phrase");

    expect(readFileSync(hooksFile, "utf8")).toBe("{not json");
    expect(skillHookMessages(pi)).toHaveLength(0);
  });

  it("pretool blocks once, posttool steers, and a read or /skill: invocation settles", async () => {
    const pre = makeSkill("pre", { bash: [{ when: "before", match: ["blocked-cmd"] }] });
    const post = makeSkill("post", { bash: [{ when: "after", match: ["post-cmd"] }] });
    const pathSkill = makeSkill("pathsec", {
      read: [{ when: "before", match: ["**/secret.txt"] }],
    });
    const reader = makeSkill("reader", { prompt: ["reader phrase"] });
    const invoker = makeSkill("invoker", { prompt: ["invoker phrase"] });
    const skills = [pre, post, pathSkill, reader, invoker];
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, skills, "hello there");
    expect(skillHookMessages(pi)).toHaveLength(0);

    const blocked = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "pre-1",
        input: { command: "blocked-cmd now" },
      },
      ctx,
    );
    expect(blocked).toEqual({
      block: true,
      reason: `Read and follow the skill \`pre\`: \`${pre.filePath}\``,
    });
    const allowed = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "pre-2",
        input: { command: "blocked-cmd now" },
      },
      ctx,
    );
    expect(allowed).toBeUndefined();

    const pathBlocked = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "read",
        toolCallId: "path-1",
        input: { path: "secret.txt" },
      },
      ctx,
    );
    expect(pathBlocked).toEqual({
      block: true,
      reason: `Read and follow the skill \`pathsec\`: \`${pathSkill.filePath}\``,
    });
    const pathAllowed = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "read",
        toolCallId: "path-2",
        input: { path: "secret.txt" },
      },
      ctx,
    );
    expect(pathAllowed).toBeUndefined();

    const postResult = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "post-1",
        input: { command: "post-cmd run" },
        content: [],
        isError: false,
      },
      ctx,
    );
    expect(postResult).toBeUndefined();
    expect(skillHookMessages(pi)).toHaveLength(1);
    expect(skillHookMessages(pi)[0]?.content).toBe(
      `Read and follow the skill \`post\`: \`${post.filePath}\``,
    );

    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "read-1",
        input: { path: reader.filePath },
        content: [],
        isError: false,
      },
      ctx,
    );
    const inputResult = await pi.fire(
      "input",
      { type: "input", text: "/skill:invoker do it", source: "interactive" },
      ctx,
    );
    expect(inputResult).toBeUndefined();

    await beforeStart(pi, ctx, skills, "reader phrase and invoker phrase");
    expect(skillHookMessages(pi)).toHaveLength(1);
  });

  it("skips the catalog and triggers in a delegated child session", async () => {
    const skill = makeSkill("child-skill", { prompt: ["child phrase"] });
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      await beforeStart(pi, ctx, [skill], "child phrase");
      expect(existsSync(hooksFile)).toBe(false);
      expect(skillHookMessages(pi)).toHaveLength(0);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });
});

describe("commit-size reminder wiring", () => {
  const reminder = (lines: number) =>
    `Commit size reminder: this commit changed ${lines} authored lines. Keep commits at most 400 changed lines (hard limit 800) by splitting the remaining work into smaller commits.`;

  async function commitLines(repo: string, file: string, lines: number, message: string) {
    await writeFileAt(
      repo,
      file,
      `${Array.from({ length: lines }, (_, i) => `${file} line ${i + 1}`).join("\n")}\n`,
    );
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-q", "-m", message]);
  }

  it("reminds once per session after a >400 commit, again only after compaction", async () => {
    const repo = join(scratch, "commit-repo");
    mkdirSync(repo, { recursive: true });
    await git(repo, ["init", "-q", "-b", "main"]);
    await git(repo, ["config", "user.email", "test@example.com"]);
    await git(repo, ["config", "user.name", "Test"]);
    await git(repo, ["config", "commit.gpgsign", "false"]);
    await writeFileAt(repo, "seed.txt", "seed\n");
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-q", "-m", "initial"]);

    const { pi, ctx } = await startSession();
    const commitCtx = createFakeContext({ cwd: repo, recordedCwd: repo });
    const messages = () =>
      pi.sentMessages.filter((m) => m.customType === "pi-workspaces.commit-reminder");
    const fireBash = (command: string, id: string) =>
      pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: "bash",
          toolCallId: id,
          input: { command },
          content: [],
          isError: false,
        },
        commitCtx,
      );

    await commitLines(repo, "big-a.txt", 401, "big a");
    await fireBash("git commit -m big", "commit-1");
    expect(messages()).toHaveLength(1);
    expect(messages()[0]?.content).toBe(reminder(401));
    expect(deliverAs(messages()[0] as FakePi["sentMessages"][number])).toBe("steer");

    await commitLines(repo, "big-b.txt", 401, "big b");
    await fireBash("git commit -m big again", "commit-2");
    expect(messages()).toHaveLength(1);

    await pi.fire("session_compact", { type: "session_compact" }, ctx);
    await commitLines(repo, "big-c.txt", 401, "big c");
    await fireBash("git commit -m big third", "commit-3");
    expect(messages()).toHaveLength(2);
    expect(messages()[1]?.content).toBe(reminder(401));

    await pi.fire("session_compact", { type: "session_compact" }, ctx);
    await commitLines(repo, "small.txt", 300, "small");
    await fireBash("git commit -m small", "commit-4");
    expect(messages()).toHaveLength(2);

    // A non-commit bash call never reminds, even with a big HEAD waiting.
    await commitLines(repo, "big-d.txt", 401, "big d");
    await fireBash("echo not-a-commit", "commit-5");
    expect(messages()).toHaveLength(2);
    await fireBash("git commit -m big fourth", "commit-6");
    expect(messages()).toHaveLength(3);
    expect(messages()[2]?.content).toBe(reminder(401));
  });
});

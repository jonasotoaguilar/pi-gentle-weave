import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let scratch = "";
let homeDir = "";
let registryFile = "";
let previousSkillsFile: string | undefined;
let previousHooksFile: string | undefined;
let previousHome: string | undefined;
let previousChildEnv: string | undefined;
let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;

beforeAll(() => {
  previousSkillsFile = process.env.PI_WORKSPACES_SKILLS_FILE;
  previousHooksFile = process.env.PI_WORKSPACES_HOOKS_FILE;
  previousHome = process.env.HOME;
  previousChildEnv = process.env.GENTLE_PI_AGENTS_CHILD;
  // These tests drive a parent session (the child case sets the flag itself); a delegated
  // worker running the suite would otherwise inherit it and skip every hook.
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  scratch = mkdtempSync(join(tmpdir(), "pi-ws-skill-hooks-"));
  // Isolate HOME so registry discovery and the legacy migration never read a real
  // ~/.pi or ~/.agents, and point the global registry at the scratch file.
  homeDir = join(scratch, "home");
  mkdirSync(homeDir, { recursive: true });
  process.env.HOME = homeDir;
  registryFile = join(scratch, "skills.json");
  process.env.PI_WORKSPACES_SKILLS_FILE = registryFile;
  delete process.env.PI_WORKSPACES_HOOKS_FILE;
});

afterAll(() => {
  if (previousSkillsFile === undefined) delete process.env.PI_WORKSPACES_SKILLS_FILE;
  else process.env.PI_WORKSPACES_SKILLS_FILE = previousSkillsFile;
  if (previousHooksFile === undefined) delete process.env.PI_WORKSPACES_HOOKS_FILE;
  else process.env.PI_WORKSPACES_HOOKS_FILE = previousHooksFile;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousChildEnv === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
  else process.env.GENTLE_PI_AGENTS_CHILD = previousChildEnv;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  fixture = await setupLifecycle();
  rmSync(registryFile, { force: true });
  rmSync(join(scratch, "skills"), { recursive: true, force: true });
  rmSync(join(homeDir, ".pi"), { recursive: true, force: true });
  rmSync(join(homeDir, ".agents"), { recursive: true, force: true });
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

function makeBeforeStartEvent(skills: SkillFixture[], prompt: string) {
  return {
    type: "before_agent_start",
    messageType: "user",
    systemPrompt: "",
    prompt,
    systemPromptOptions: { skills },
  };
}

function beforeStart(
  pi: FakePi,
  ctx: FakeContext,
  skills: SkillFixture[],
  prompt: string,
): Promise<unknown> {
  return pi.fire("before_agent_start", makeBeforeStartEvent(skills, prompt), ctx);
}

function skillHookMessages(pi: FakePi) {
  return pi.sentMessages.filter((message) => message.customType === "pi-workspaces.skill-hook");
}

function deliverAs(message: FakePi["sentMessages"][number]): string | undefined {
  return (message.options as unknown as { deliverAs?: string } | undefined)?.deliverAs;
}

function readRegistry(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(registryFile, "utf8")) as Record<string, Record<string, unknown>>;
}

function seedRegistry(entries: Record<string, unknown>): void {
  mkdirSync(dirname(registryFile), { recursive: true });
  writeFileSync(registryFile, `${JSON.stringify(entries, null, 2)}\n`);
}

function projectRegistryPath(): string {
  return join(fixture.repo, ".pi", "skills", "skills.json");
}

function seedProjectRegistry(entries: Record<string, unknown>): void {
  const file = projectRegistryPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
}

function readProjectRegistry(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(projectRegistryPath(), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
}

function registryEntry(
  skill: SkillFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: skill.name,
    enabled: true,
    available: true,
    path: skill.filePath,
    hooks: { enabled: true, prompt: [], pretool: {}, posttool: {}, readFirst: [] },
    ...overrides,
  };
}

describe("skill registry wiring", () => {
  it("creates the registry from loaded skills and steers on a prompt match (S1, S2)", async () => {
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

    expect(existsSync(registryFile)).toBe(true);
    const text = readFileSync(registryFile, "utf8");
    expect(text.startsWith(`{\n  "${alpha.filePath}"`)).toBe(true);
    expect(text.endsWith("}\n")).toBe(true);
    const registry = readRegistry();
    expect(registry[alpha.filePath]).toEqual({
      name: "alpha",
      enabled: true,
      available: true,
      path: alpha.filePath,
      hooks: {
        enabled: true,
        prompt: ["rocket launch"],
        pretool: { bash: ["git push"] },
        posttool: { bash: ["gh pr create"], read: ["**/*.md"] },
        readFirst: [],
      },
    });
    expect(registry[beta.filePath]).toEqual({
      name: "beta",
      enabled: true,
      available: true,
      path: beta.filePath,
      hooks: { enabled: true, prompt: [], pretool: {}, posttool: {}, readFirst: [] },
    });
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(
      `Skill hook · prompt\nRead and follow the skill \`alpha\`: \`${alpha.filePath}\``,
    );
    expect(messages[0]?.display).toBe(true);
    expect(deliverAs(messages[0] as FakePi["sentMessages"][number])).toBe("steer");

    // The detector runs on every host-supplied list: deleting the file and firing again
    // with the same skills recreates it, with no second reminder for the settled skill.
    rmSync(registryFile, { force: true });
    await beforeStart(pi, ctx, [alpha, beta], "unrelated words");
    expect(existsSync(registryFile)).toBe(true);
    expect(readRegistry()[alpha.filePath]).toMatchObject({ available: true });
    expect(skillHookMessages(pi)).toHaveLength(1);
  });

  it("keeps hand-added hooks and hooks.enabled:false through the update, and only the enabled one fires (S6, S11)", async () => {
    const manual = makeSkill("manual-skill");
    const hooksOff = makeSkill("hooks-off-skill", {
      prompt: ["off phrase"],
      bash: [{ when: "before", match: ["off-tool"] }],
    });
    seedRegistry({
      [manual.filePath]: registryEntry(manual, {
        hooks: {
          enabled: true,
          prompt: ["manual phrase"],
          pretool: { bash: ["manual-tool"] },
          posttool: {},
        },
      }),
      [hooksOff.filePath]: registryEntry(hooksOff, {
        hooks: {
          enabled: false,
          prompt: ["off phrase"],
          pretool: { bash: ["off-tool"] },
          posttool: {},
        },
      }),
    });
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([manual, hooksOff], "manual phrase plus off phrase");
    await pi.fire("before_agent_start", event, ctx);

    const registry = readRegistry();
    expect(registry[manual.filePath]).toMatchObject({
      enabled: true,
      available: true,
      hooks: {
        enabled: true,
        prompt: ["manual phrase"],
        pretool: { bash: ["manual-tool"] },
      },
    });
    expect(registry[hooksOff.filePath]).toMatchObject({
      enabled: true,
      hooks: { enabled: false },
    });
    // hooks.enabled:false keeps the skill in the agent context.
    const contextSkills = event.systemPromptOptions.skills as unknown[];
    expect(contextSkills).toHaveLength(2);
    expect(contextSkills[1]).toBe(hooksOff);
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(
      `Skill hook · prompt\nRead and follow the skill \`manual-skill\`: \`${manual.filePath}\``,
    );
    const offCall = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "bash", toolCallId: "off-1", input: { command: "off-tool" } },
      ctx,
    );
    expect(offCall).toBeUndefined();
  });

  it("enabled:false removes the skill from the agent context and its hooks do not fire (S4)", async () => {
    const gone = makeSkill("gone-skill", {
      prompt: ["gone phrase"],
      bash: [{ when: "before", match: ["gone-tool"] }],
    });
    const keeper = makeSkill("keeper", { prompt: ["keeper phrase"] });
    seedRegistry({
      [gone.filePath]: registryEntry(gone, {
        enabled: false,
        hooks: {
          enabled: true,
          prompt: ["gone phrase"],
          pretool: { bash: ["gone-tool"] },
          posttool: {},
        },
      }),
    });
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([gone, keeper], "gone phrase and keeper phrase");
    await pi.fire("before_agent_start", event, ctx);

    // The disabled skill is filtered out of the host array (same object references kept);
    // the prompt reminder for the remaining skill still fires.
    const contextSkills = event.systemPromptOptions.skills as unknown[];
    expect(contextSkills).toHaveLength(1);
    expect(contextSkills[0]).toBe(keeper);
    expect(readRegistry()[gone.filePath]).toMatchObject({ enabled: false, available: true });
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(
      `Skill hook · prompt\nRead and follow the skill \`keeper\`: \`${keeper.filePath}\``,
    );
    const goneCall = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "gone-1",
        input: { command: "gone-tool" },
      },
      ctx,
    );
    expect(goneCall).toBeUndefined();
  });

  it("a project override disables a global skill only here: filtered from context, hooks silent, global untouched (S5)", async () => {
    const skill = makeSkill("proj-off", {
      prompt: ["proj off phrase"],
      bash: [{ when: "before", match: ["proj-off-tool"] }],
    });
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        hooks: {
          enabled: true,
          prompt: ["proj off phrase"],
          pretool: { bash: ["proj-off-tool"] },
          posttool: {},
        },
      }),
    });
    seedProjectRegistry({
      [skill.filePath]: { name: skill.name, path: skill.filePath, enabled: false },
    });
    const { pi, ctx } = await startSession();
    const event = makeBeforeStartEvent([skill], "proj off phrase");
    await pi.fire("before_agent_start", event, ctx);
    expect(event.systemPromptOptions.skills as unknown[]).toHaveLength(0);
    expect(skillHookMessages(pi)).toHaveLength(0);
    const call = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "po-1",
        input: { command: "proj-off-tool" },
      },
      ctx,
    );
    expect(call).toBeUndefined();
    // The global entry stays enabled and available; the minimal override survives untouched.
    expect(readRegistry()[skill.filePath]).toMatchObject({ enabled: true, available: true });
    expect(readProjectRegistry()[skill.filePath]).toEqual({
      name: skill.name,
      path: skill.filePath,
      enabled: false,
    });
  });

  it("a project override enables a globally disabled skill here: in context and hooks fire (S5)", async () => {
    const skill = makeSkill("proj-on", { prompt: ["proj on phrase"] });
    const toolSkill = makeSkill("proj-on-bash", {
      bash: [{ when: "before", match: ["proj-on-tool"] }],
    });
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        enabled: false,
        hooks: { enabled: true, prompt: ["proj on phrase"], pretool: {}, posttool: {} },
      }),
      [toolSkill.filePath]: registryEntry(toolSkill, {
        enabled: false,
        hooks: {
          enabled: true,
          prompt: [],
          pretool: { bash: ["proj-on-tool"] },
          posttool: {},
        },
      }),
    });
    seedProjectRegistry({
      [skill.filePath]: { name: skill.name, path: skill.filePath, enabled: true },
      [toolSkill.filePath]: { name: toolSkill.name, path: toolSkill.filePath, enabled: true },
    });
    const { pi, ctx } = await startSession();
    const event = makeBeforeStartEvent([skill, toolSkill], "proj on phrase");
    await pi.fire("before_agent_start", event, ctx);
    expect((event.systemPromptOptions.skills as unknown[])[0]).toBe(skill);
    expect((event.systemPromptOptions.skills as unknown[])[1]).toBe(toolSkill);
    // The global entries stay disabled; availability/hooks come from them.
    expect(readRegistry()[skill.filePath]).toMatchObject({ enabled: false, available: true });
    expect(readProjectRegistry()[skill.filePath]).toEqual({
      name: skill.name,
      path: skill.filePath,
      enabled: true,
    });
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(
      `Skill hook · prompt\nRead and follow the skill \`proj-on\`: \`${skill.filePath}\``,
    );
    const call = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "pon-1",
        input: { command: "proj-on-tool" },
      },
      ctx,
    );
    expect(call).toEqual({
      block: true,
      reason: `Read and follow the skill \`proj-on-bash\`: \`${toolSkill.filePath}\``,
    });
  });

  it("a mid-session re-enable re-indexes the skill and its hooks fire again (S4)", async () => {
    const skill = makeSkill("flip-skill", { prompt: ["flip phrase"] });
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        enabled: false,
        hooks: { enabled: true, prompt: ["flip phrase"], pretool: {}, posttool: {} },
      }),
    });
    const { pi, ctx } = await startSession();

    const first = makeBeforeStartEvent([skill], "flip phrase");
    await pi.fire("before_agent_start", first, ctx);
    expect(first.systemPromptOptions.skills as unknown[]).toHaveLength(0);
    expect(skillHookMessages(pi)).toHaveLength(0);

    // The user re-enables the skill in the registry file mid-session.
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        enabled: true,
        hooks: { enabled: true, prompt: ["flip phrase"], pretool: {}, posttool: {} },
      }),
    });
    const second = makeBeforeStartEvent([skill], "flip phrase");
    await pi.fire("before_agent_start", second, ctx);
    expect((second.systemPromptOptions.skills as unknown[])[0]).toBe(skill);
    const messages = skillHookMessages(pi);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(
      `Skill hook · prompt\nRead and follow the skill \`flip-skill\`: \`${skill.filePath}\``,
    );
  });

  it("hooks.enabled:false keeps the skill in context but fires no trigger (S6)", async () => {
    const skill = makeSkill("quiet-skill", {
      prompt: ["quiet phrase"],
      bash: [{ when: "before", match: ["quiet-tool"] }],
    });
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        hooks: {
          enabled: false,
          prompt: ["quiet phrase"],
          pretool: { bash: ["quiet-tool"] },
          posttool: {},
        },
      }),
    });
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([skill], "quiet phrase");
    await pi.fire("before_agent_start", event, ctx);

    expect((event.systemPromptOptions.skills as unknown[])[0]).toBe(skill);
    expect(readRegistry()[skill.filePath]).toMatchObject({
      enabled: true,
      available: true,
      hooks: { enabled: false },
    });
    expect(skillHookMessages(pi)).toHaveLength(0);
    const call = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "quiet-1",
        input: { command: "quiet-tool" },
      },
      ctx,
    );
    expect(call).toBeUndefined();
  });

  it("a project hooks override keeps the skill in context but turns prompt/pretool hooks off here only", async () => {
    const skill = makeSkill("proj-hooks-off", {
      prompt: ["proj hooks off phrase"],
      bash: [{ when: "before", match: ["proj-hooks-off-tool"] }],
    });
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        hooks: {
          enabled: true,
          prompt: ["proj hooks off phrase"],
          pretool: { bash: ["proj-hooks-off-tool"] },
          posttool: {},
        },
      }),
    });
    seedProjectRegistry({
      [skill.filePath]: { name: skill.name, path: skill.filePath, hooks: { enabled: false } },
    });
    const { pi, ctx } = await startSession();
    const event = makeBeforeStartEvent([skill], "proj hooks off phrase");
    await pi.fire("before_agent_start", event, ctx);
    // Still visible/available in this project; only its hooks stop firing.
    expect((event.systemPromptOptions.skills as unknown[])[0]).toBe(skill);
    expect(skillHookMessages(pi)).toHaveLength(0);
    const call = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "pho-1",
        toolName: "bash",
        input: { command: "proj-hooks-off-tool" },
      },
      ctx,
    );
    expect(call).toBeUndefined();
    // The global entry keeps hooks on; the minimal project override survives the refresh untouched.
    expect(readRegistry()[skill.filePath]).toMatchObject({
      enabled: true,
      available: true,
      hooks: { enabled: true },
    });
    expect(readProjectRegistry()[skill.filePath]).toEqual({
      name: skill.name,
      path: skill.filePath,
      hooks: { enabled: false },
    });
  });

  it("a project hooks override also turns pretool hooks off in a delegated child session", async () => {
    const skill = makeSkill("child-hooks-off", {
      bash: [{ when: "before", match: ["child-hooks-off-tool"] }],
    });
    seedRegistry({
      [skill.filePath]: registryEntry(skill, {
        hooks: {
          enabled: true,
          prompt: [],
          pretool: { bash: ["child-hooks-off-tool"] },
          posttool: {},
        },
      }),
    });
    seedProjectRegistry({
      [skill.filePath]: { name: skill.name, path: skill.filePath, hooks: { enabled: false } },
    });
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      const event = makeBeforeStartEvent([skill], "hello");
      await pi.fire("before_agent_start", event, ctx);
      expect((event.systemPromptOptions.skills as unknown[])[0]).toBe(skill);
      const call = await pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "cho-1",
          toolName: "bash",
          input: { command: "child-hooks-off-tool" },
        },
        ctx,
      );
      expect(call).toBeUndefined();
      expect(skillHookMessages(pi)).toHaveLength(0);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("keeps a deleted skill's entry with available:false and stops its hooks (S3, S5)", async () => {
    const skill = makeSkill("deleted-skill", {
      prompt: ["deleted phrase"],
      bash: [{ when: "before", match: ["deleted-tool"] }],
    });
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    expect(readRegistry()[skill.filePath]).toMatchObject({ available: true });
    const blocked = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "del-1",
        input: { command: "deleted-tool" },
      },
      ctx,
    );
    expect(blocked).toEqual({
      block: true,
      reason: `Read and follow the skill \`deleted-skill\`: \`${skill.filePath}\``,
    });

    // The skill is gone: the host loads nothing any more (empty list still updates, S5).
    await beforeStart(pi, ctx, [], "deleted phrase");
    expect(readRegistry()[skill.filePath]).toEqual({
      name: "deleted-skill",
      enabled: true,
      available: false,
      path: skill.filePath,
      hooks: {
        enabled: true,
        prompt: ["deleted phrase"],
        pretool: { bash: ["deleted-tool"] },
        posttool: {},
        readFirst: [],
      },
    });
    expect(skillHookMessages(pi)).toHaveLength(0);
    const afterDelete = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "del-2",
        input: { command: "deleted-tool" },
      },
      ctx,
    );
    expect(afterDelete).toBeUndefined();
  });

  it("records a collision with the loaded winner available and the disk loser unavailable (S7)", async () => {
    const winner = makeSkill("dup");
    const loserBase = join(homeDir, ".agents", "skills", "dup-loser");
    mkdirSync(loserBase, { recursive: true });
    const loserPath = join(loserBase, "SKILL.md");
    writeFileSync(loserPath, "---\nname: dup\n---\n# dup loser\n");
    const { pi, ctx } = await startSession();

    await beforeStart(pi, ctx, [winner], "hello");

    const registry = readRegistry();
    expect(registry[winner.filePath]).toMatchObject({
      name: "dup",
      enabled: true,
      available: true,
      path: winner.filePath,
    });
    expect(registry[loserPath]).toMatchObject({
      name: "dup",
      enabled: true,
      available: false,
      path: loserPath,
    });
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

  it("leaves an invalid JSON registry byte-untouched, contributes no triggers, and never hides skills (S4, S11)", async () => {
    const skill = makeSkill("broken", { prompt: ["broken phrase"] });
    mkdirSync(dirname(registryFile), { recursive: true });
    writeFileSync(registryFile, "{not json");
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([skill], "broken phrase");
    await pi.fire("before_agent_start", event, ctx);

    expect(readFileSync(registryFile, "utf8")).toBe("{not json");
    expect((event.systemPromptOptions.skills as unknown[])[0]).toBe(skill);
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
      `Skill hook · posttool\nRead and follow the skill \`post\`: \`${post.filePath}\``,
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

  it("pretool names every skill matching the same path in one block instead of blocking sequentially", async () => {
    const one = makeSkill("doc-one", { read: [{ when: "before", match: ["docs/**"] }] });
    const two = makeSkill("doc-two", { read: [{ when: "before", match: ["docs/**"] }] });
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [one, two], "hello");
    const call = (id: string) =>
      pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: "read",
          toolCallId: id,
          input: { path: "docs/a.md" },
        },
        ctx,
      );
    expect(await call("doc-1")).toEqual({
      block: true,
      reason: `Read and follow the skills \`doc-one\`, \`doc-two\`: \`${one.filePath}\`, \`${two.filePath}\``,
    });
    expect(await call("doc-2")).toBeUndefined();
  });

  it("runs pretool, read-settling and posttool hooks in a delegated child session", async () => {
    const pre = makeSkill("child-pre", {
      bash: [{ when: "before", match: ["child-pre-cmd"] }],
    });
    const post = makeSkill("child-post", {
      bash: [{ when: "after", match: ["child-post-cmd"] }],
    });
    const reader = makeSkill("child-reader-skill", {
      bash: [{ when: "before", match: ["child-read-cmd"] }],
    });
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      const event = makeBeforeStartEvent([pre, post, reader], "hello");
      await pi.fire("before_agent_start", event, ctx);
      // No registry refresh or file creation in a child.
      expect(existsSync(registryFile)).toBe(false);
      expect((event.systemPromptOptions.skills as unknown[])[0]).toBe(pre);
      expect(skillHookMessages(pi)).toHaveLength(0);

      const fireBash = (command: string, id: string) =>
        pi.fire(
          "tool_call",
          { type: "tool_call", toolName: "bash", toolCallId: id, input: { command } },
          ctx,
        );
      const fireReadResult = (path: string, id: string) =>
        pi.fire(
          "tool_result",
          {
            type: "tool_result",
            toolName: "read",
            toolCallId: id,
            input: { path },
            content: [],
            isError: false,
          },
          ctx,
        );

      // Reading the SKILL.md settles the reader skill before any matching call.
      await fireReadResult(reader.filePath, "child-read-1");
      expect(await fireBash("child-read-cmd now", "child-read-2")).toBeUndefined();

      // Pretool blocks the matching call once with the read-skill reminder.
      expect(await fireBash("child-pre-cmd now", "child-pre-1")).toEqual({
        block: true,
        reason: `Read and follow the skill \`child-pre\`: \`${pre.filePath}\``,
      });
      await fireReadResult(pre.filePath, "child-pre-2");
      expect(await fireBash("child-pre-cmd now", "child-pre-3")).toBeUndefined();

      // Posttool steering still fires in the child.
      await pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: "bash",
          toolCallId: "child-post-1",
          input: { command: "child-post-cmd run" },
          content: [],
          isError: false,
        },
        ctx,
      );
      expect(skillHookMessages(pi)).toHaveLength(1);
      expect(skillHookMessages(pi)[0]?.content).toBe(
        `Skill hook \u00b7 posttool\nRead and follow the skill \`child-post\`: \`${post.filePath}\``,
      );

      // Workspace routing/guards stay primary-only: a plain write is never intercepted.
      expect(
        await pi.fire(
          "tool_call",
          {
            type: "tool_call",
            toolName: "write",
            toolCallId: "child-write-1",
            input: { path: join(fixture.repo, "child-write.txt") },
          },
          ctx,
        ),
      ).toBeUndefined();
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("runs child skill hooks from the read-only existing registry when the host skills catalog is empty", async () => {
    const pre = makeSkill("reg-child-pre");
    const post = makeSkill("reg-child-post");
    const reader = makeSkill("reg-child-reader");
    seedRegistry({
      [pre.filePath]: registryEntry(pre, {
        hooks: {
          enabled: true,
          prompt: [],
          pretool: { bash: ["reg-child-pre-cmd"] },
          posttool: {},
        },
      }),
      [post.filePath]: registryEntry(post, {
        hooks: {
          enabled: true,
          prompt: [],
          pretool: {},
          posttool: { bash: ["reg-child-post-cmd"] },
        },
      }),
      [reader.filePath]: registryEntry(reader, {
        hooks: {
          enabled: true,
          prompt: [],
          pretool: { bash: ["reg-child-read-cmd"] },
          posttool: {},
        },
      }),
    });
    const registryTextBefore = readFileSync(registryFile, "utf8");
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      // Gentle Shell empties the catalog in package children: skills = [].
      await beforeStart(pi, ctx, [], "hello");
      const fireBash = (command: string, id: string) =>
        pi.fire(
          "tool_call",
          { type: "tool_call", toolName: "bash", toolCallId: id, input: { command } },
          ctx,
        );
      expect(await fireBash("reg-child-pre-cmd now", "reg-pre-1")).toEqual({
        block: true,
        reason: `Read and follow the skill \`reg-child-pre\`: \`${pre.filePath}\``,
      });
      await pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: "read",
          toolCallId: "reg-read-1",
          input: { path: reader.filePath },
          content: [],
          isError: false,
        },
        ctx,
      );
      expect(await fireBash("reg-child-read-cmd now", "reg-read-2")).toBeUndefined();
      expect(await fireBash("reg-child-pre-cmd now", "reg-pre-2")).toBeUndefined();
      await pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: "bash",
          toolCallId: "reg-post-1",
          input: { command: "reg-child-post-cmd run" },
          content: [],
          isError: false,
        },
        ctx,
      );
      expect(skillHookMessages(pi)).toHaveLength(1);
      expect(skillHookMessages(pi)[0]?.content).toBe(
        `Skill hook \u00b7 posttool\nRead and follow the skill \`reg-child-post\`: \`${post.filePath}\``,
      );
      // The child only read the existing registry: nothing was created or rewritten.
      expect(readFileSync(registryFile, "utf8")).toBe(registryTextBefore);
      expect(existsSync(projectRegistryPath())).toBe(false);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("reads the parent project registry for a child delegated into another worktree", async () => {
    const pre = makeSkill("parent-reg-pre");
    const post = makeSkill("parent-reg-post");
    const hooksFor = (pretool: Record<string, string[]>, posttool: Record<string, string[]>) => ({
      enabled: true,
      prompt: [],
      pretool,
      posttool,
    });
    const enabledEntries = {
      [pre.filePath]: registryEntry(pre, {
        hooks: hooksFor({ bash: ["parent-reg-pre-cmd"] }, {}),
      }),
      [post.filePath]: registryEntry(post, {
        hooks: hooksFor({}, { bash: ["parent-reg-post-cmd"] }),
      }),
    };
    // The parent workspace cwd holds the authoritative project registry.
    const parentWs = join(scratch, "parent-ws");
    mkdirSync(parentWs, { recursive: true });
    const parentRegistryFile = join(parentWs, ".pi", "skills", "skills.json");
    mkdirSync(dirname(parentRegistryFile), { recursive: true });
    writeFileSync(parentRegistryFile, `${JSON.stringify(enabledEntries, null, 2)}\n`);
    const parentRegistryText = readFileSync(parentRegistryFile, "utf8");
    // A conflicting disabled project registry at the primary checkout (the fallback
    // candidate) must lose to the parent workspace record.
    seedProjectRegistry({
      [pre.filePath]: registryEntry(pre, {
        enabled: false,
        hooks: hooksFor({ bash: ["parent-reg-pre-cmd"] }, {}),
      }),
      [post.filePath]: registryEntry(post, {
        enabled: false,
        hooks: hooksFor({}, { bash: ["parent-reg-post-cmd"] }),
      }),
    });
    // The child runs in its own real git worktree, which has no registry at all.
    const childWt = join(scratch, "child-wt");
    await git(fixture.repo, ["worktree", "add", "-q", "-b", "child-wt-branch", childWt]);
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const pi = createFakePi();
      installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
      const ctx = createFakeContext({ cwd: childWt, recordedCwd: childWt });
      await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
      // Bind the session to a managed child workspace whose parent is the parent workspace.
      const st = installed.state();
      const registry = st?.registry ?? null;
      const repositoryId = st?.repository?.id ?? "";
      expect(registry).not.toBeNull();
      expect(repositoryId).not.toBe("");
      if (registry === null || st === null) throw new Error("child session state unavailable");
      const parent = registry.workspaces.markCreated(
        registry.workspaces.createIntent({
          repositoryId,
          kind: "root",
          provenance: "manual",
          path: parentWs,
          displayName: "parent-ws",
        }).id,
      );
      const child = registry.workspaces.markCreated(
        registry.workspaces.createIntent({
          repositoryId,
          kind: "worker",
          provenance: "manual",
          path: childWt,
          parentWorkspaceId: parent.id,
          displayName: "child-wt",
        }).id,
      );
      st.binding = { kind: "managed", workspace: child };

      await beforeStart(pi, ctx, [], "hello");
      expect(
        await pi.fire(
          "tool_call",
          {
            type: "tool_call",
            toolName: "bash",
            toolCallId: "parent-reg-1",
            input: { command: "parent-reg-pre-cmd now" },
          },
          ctx,
        ),
      ).toEqual({
        block: true,
        reason: `Read and follow the skill \`parent-reg-pre\`: \`${pre.filePath}\``,
      });
      await pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: "bash",
          toolCallId: "parent-reg-2",
          input: { command: "parent-reg-post-cmd run" },
          content: [],
          isError: false,
        },
        ctx,
      );
      expect(skillHookMessages(pi)).toHaveLength(1);
      expect(skillHookMessages(pi)[0]?.content).toBe(
        `Skill hook \u00b7 posttool\nRead and follow the skill \`parent-reg-post\`: \`${post.filePath}\``,
      );
      // Read-only: the parent registry is untouched and nothing was created in the child cwd.
      expect(readFileSync(parentRegistryFile, "utf8")).toBe(parentRegistryText);
      expect(existsSync(join(childWt, ".pi", "skills", "skills.json"))).toBe(false);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("disables prompt and /skill: settling in a delegated child while the same setup fires in primary", async () => {
    const skill = makeSkill("child-prompt-skill", {
      prompt: ["child prompt phrase"],
      bash: [{ when: "before", match: ["child-prompt-cmd"] }],
    });
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      await beforeStart(pi, ctx, [skill], "please child prompt phrase");
      // Child messages come from the parent agent, not the user: no prompt reminder.
      expect(skillHookMessages(pi)).toHaveLength(0);
      await pi.fire(
        "input",
        { type: "input", text: "/skill:child-prompt-skill do it", source: "interactive" },
        ctx,
      );
      // Neither the prompt nor the input settled the skill, so pretool still blocks once.
      expect(
        await pi.fire(
          "tool_call",
          {
            type: "tool_call",
            toolName: "bash",
            toolCallId: "child-prompt-1",
            input: { command: "child-prompt-cmd now" },
          },
          ctx,
        ),
      ).toEqual({
        block: true,
        reason: `Read and follow the skill \`child-prompt-skill\`: \`${skill.filePath}\``,
      });
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
    if (installed !== null) {
      await installed.close();
      installed = null;
    }
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "please child prompt phrase");
    expect(skillHookMessages(pi)).toHaveLength(1);
    expect(skillHookMessages(pi)[0]?.content).toBe(
      `Skill hook \u00b7 prompt\nRead and follow the skill \`child-prompt-skill\`: \`${skill.filePath}\``,
    );
  });
});

describe("readFirst tool gate", () => {
  it("blocks comments_audit until the skill SKILL.md was read, then passes (S2)", async () => {
    const gated = makeSkill("audit-gated", {
      enabled: true,
      prompt: [],
      pretool: {},
      posttool: {},
      readFirst: ["comments_audit"],
    });
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [gated], "hello");
    const fireAudit = (id: string, extra: Record<string, unknown> = {}) =>
      pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: "comments_audit",
          toolCallId: id,
          input: {},
          ...extra,
        },
        ctx,
      );
    const expected = {
      block: true,
      reason: `Read and follow the skill \`audit-gated\`: \`${gated.filePath}\``,
    };
    expect(await fireAudit("rf-1")).toEqual(expected);
    // The refusal does not settle: a second identical call is blocked again.
    expect(await fireAudit("rf-2")).toEqual(expected);
    // A nested codemode call (parentToolCallId set) is blocked the same way.
    expect(await fireAudit("rf-3", { parentToolCallId: "parent-codemode-1" })).toEqual(expected);
    // A successful read of the SKILL.md opens the gate.
    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "rf-read-1",
        input: { path: gated.filePath },
        content: [],
        isError: false,
      },
      ctx,
    );
    expect(await fireAudit("rf-4")).toBeUndefined();
  });

  it("uses the real shipped content-quality manifest: comments_audit blocked until skills/content-quality/SKILL.md is read (S3)", async () => {
    const skillDir = join(process.cwd(), "skills", "content-quality");
    const filePath = join(skillDir, "SKILL.md");
    const skill = { name: "content-quality", filePath, baseDir: skillDir };
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const fireAudit = (id: string) =>
      pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "comments_audit", toolCallId: id, input: {} },
        ctx,
      );
    expect(await fireAudit("cq-rf-1")).toEqual({
      block: true,
      reason: `Read and follow the skill \`content-quality\`: \`${filePath}\``,
    });
    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "cq-rf-read-1",
        input: { path: filePath },
        content: [],
        isError: false,
      },
      ctx,
    );
    expect(await fireAudit("cq-rf-2")).toBeUndefined();
  });
  it("uses the real shipped pr-strategy manifest: pr_publish blocked until skills/pr-strategy/SKILL.md is read", async () => {
    const skillDir = join(process.cwd(), "skills", "pr-strategy");
    const filePath = join(skillDir, "SKILL.md");
    const skill = { name: "pr-strategy", filePath, baseDir: skillDir };
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const firePublish = (id: string, extra: Record<string, unknown> = {}) =>
      pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "pr_publish", toolCallId: id, input: {}, ...extra },
        ctx,
      );
    const expected = {
      block: true,
      reason: `Read and follow the skill \`pr-strategy\`: \`${filePath}\``,
    };
    expect(await firePublish("pr-rf-1")).toEqual(expected);
    // The refusal does not settle, and a nested codemode call is blocked the same way.
    expect(await firePublish("pr-rf-2", { parentToolCallId: "parent-codemode-1" })).toEqual(
      expected,
    );
    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "pr-rf-read-1",
        input: { path: filePath },
        content: [],
        isError: false,
      },
      ctx,
    );
    expect(await firePublish("pr-rf-3")).toBeUndefined();
  });
});

describe("commit-size reminder wiring", () => {
  const reminder = (lines: number) =>
    `Commit size reminder: this commit changed ${lines} authored lines. Split the next commit so each stays at most 400 authored lines (hard maximum 800).`;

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

describe("skill read whole-file stripping (S2, S4)", () => {
  it("read with offset and limit on the skill's SKILL.md strips them and returns undefined (S2)", async () => {
    const skill = makeSkill("whole-skill");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const input = { path: skill.filePath, offset: 5, limit: 10 };
    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "whole-1", input },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(input).toEqual({ path: skill.filePath });
  });

  it("read with offset and limit on a reference file inside the skill folder strips them (S2, S4)", async () => {
    const skill = makeSkill("reference-skill");
    const referencePath = join(skill.baseDir, "references", "guide.md");
    mkdirSync(join(skill.baseDir, "references"), { recursive: true });
    writeFileSync(referencePath, "# guide\n");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const input = { path: referencePath, offset: 3, limit: 7 };
    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "whole-2", input },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(input).toEqual({ path: referencePath });
  });

  it("keeps limits and allows bash for a JSON asset with a spaced filename (S2)", async () => {
    const skill = makeSkill("json-asset-skill");
    const path = join(skill.baseDir, "assets", "read me.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{}\n");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");

    const alias = `@${path.replace("read me", "read\u00a0me")}`;
    const input = { path: alias, offset: 2, limit: 1 };
    expect(
      await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "read", toolCallId: "read-json-asset", input },
        ctx,
      ),
    ).toBeUndefined();
    expect(input).toEqual({ path: alias, offset: 2, limit: 1 });
    expect(
      await pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "bash-json-asset",
          input: { command: `cat "${path}"` },
        },
        ctx,
      ),
    ).toBeUndefined();
  });

  it("read with offset and limit on a non-markdown file inside a skill folder preserves them (S2)", async () => {
    const skill = makeSkill("asset-skill");
    const scriptPath = join(skill.baseDir, "scripts", "docs-check.mjs");
    mkdirSync(dirname(scriptPath), { recursive: true });
    writeFileSync(scriptPath, "// docs-check\n");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const input = { path: scriptPath, offset: 2, limit: 8 };
    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "whole-asset", input },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(input).toEqual({ path: scriptPath, offset: 2, limit: 8 });
  });

  it("read with offset and limit outside every skill preserves them and returns undefined (S2, S4)", async () => {
    const skill = makeSkill("outside-skill");
    const notesPath = join(fixture.repo, "notes.md");
    writeFileSync(notesPath, "notes\n");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const input = { path: notesPath, offset: 2, limit: 9 };
    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "whole-3", input },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(input).toEqual({ path: notesPath, offset: 2, limit: 9 });
  });
});

describe("skill bash read guard (S1, S3)", () => {
  const guardReason = (path: string) =>
    `Blocked: skills are read completely with the read tool, never through bash. Use read on ${path}.`;

  const fireBash = (pi: FakePi, ctx: FakeContext, command: string, id: string): Promise<unknown> =>
    pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "bash", toolCallId: id, input: { command } },
      ctx,
    );

  it("blocks cat, sed, head and inline-python reads of a skill file (S1)", async () => {
    const skill = makeSkill("guarded-skill");
    const referencePath = join(skill.baseDir, "references", "guide.md");
    mkdirSync(join(skill.baseDir, "references"), { recursive: true });
    writeFileSync(referencePath, "# guide\n");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    const realSkill = realpathSync(skill.filePath);
    const realReference = realpathSync(referencePath);
    const cases: Array<[string, string, string]> = [
      [`cat ${skill.filePath}`, realSkill, "guard-cat"],
      [`sed -n '1,60p' ${skill.filePath}`, realSkill, "guard-sed"],
      [`head -n 20 ${referencePath}`, realReference, "guard-head"],
      [`python3 -c "print(open('${skill.filePath}').read())"`, realSkill, "guard-python"],
    ];
    for (const [command, expectedPath, id] of cases) {
      expect(await fireBash(pi, ctx, command, id)).toEqual({
        block: true,
        reason: guardReason(expectedPath),
      });
    }
  });

  it("lets a bash command run a non-markdown file inside the skill folder through (S2)", async () => {
    const skill = makeSkill("script-skill");
    const scriptPath = join(skill.baseDir, "scripts", "docs-check.mjs");
    mkdirSync(dirname(scriptPath), { recursive: true });
    writeFileSync(scriptPath, "// docs-check\n");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    expect(
      await fireBash(pi, ctx, `node ${scriptPath} --docs docs`, "guard-script"),
    ).toBeUndefined();
  });

  it("lets a bash command touching no skill file through (S1)", async () => {
    const skill = makeSkill("untouched-skill");
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    expect(
      await fireBash(pi, ctx, `cat ${join(fixture.repo, "README.md")}`, "guard-ok"),
    ).toBeUndefined();
  });

  it("failed read result does not settle, and blocked read settles no other skill (S3)", async () => {
    const a = makeSkill("probe-a");
    const b = makeSkill("probe-b", { bash: [{ when: "before", match: ["probe-fire"] }] });
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [a, b], "hello");
    expect(await fireBash(pi, ctx, `cat ${a.filePath} # probe-fire`, "p1")).toEqual({
      block: true,
      reason: guardReason(realpathSync(a.filePath)),
    });
    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "p2",
        input: { path: b.filePath },
        content: [],
        isError: true,
      },
      ctx,
    );
    expect(await fireBash(pi, ctx, "echo probe-fire", "p3")).toEqual({
      block: true,
      reason: `Read and follow the skill \`probe-b\`: \`${b.filePath}\``,
    });
  });

  it("a blocked bash read settles no skill, so the trigger still fires next (S3)", async () => {
    const skill = makeSkill("guarded-trigger-skill", {
      bash: [{ when: "before", match: ["guarded-trigger"] }],
    });
    const { pi, ctx } = await startSession();
    await beforeStart(pi, ctx, [skill], "hello");
    expect(
      await fireBash(pi, ctx, `cat ${skill.filePath} # guarded-trigger`, "guard-settle-1"),
    ).toEqual({ block: true, reason: guardReason(realpathSync(skill.filePath)) });
    expect(await fireBash(pi, ctx, "echo guarded-trigger", "guard-settle-2")).toEqual({
      block: true,
      reason: `Read and follow the skill \`${skill.name}\`: \`${skill.filePath}\``,
    });
  });
});

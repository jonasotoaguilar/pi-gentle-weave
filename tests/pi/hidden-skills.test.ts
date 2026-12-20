import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import {
  resetGhStackProbeForTests,
  setGhStackProbeForTests,
} from "../../lib/chained-pr/gh-stack.ts";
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
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  scratch = mkdtempSync(join(tmpdir(), "pi-ws-hidden-skills-"));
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
  // Deterministic availability: unit tests never spawn a real `gh`. Available by
  // default so the existing S12 expectations hold; S11 tests flip the seam.
  setGhStackProbeForTests(() => true);
  fixture = await setupLifecycle();
  rmSync(registryFile, { force: true });
  rmSync(join(scratch, "skills"), { recursive: true, force: true });
  rmSync(join(homeDir, ".pi"), { recursive: true, force: true });
  rmSync(join(homeDir, ".agents"), { recursive: true, force: true });
});

afterEach(async () => {
  resetGhStackProbeForTests();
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

function makeSkill(name: string, manifest?: unknown, dirName = name): SkillFixture {
  const baseDir = join(scratch, "skills", dirName);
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

function fireBash(pi: FakePi, ctx: FakeContext, command: string, id: string) {
  return pi.fire(
    "tool_call",
    { type: "tool_call", toolName: "bash", toolCallId: id, input: { command } },
    ctx,
  );
}

function skillHookMessages(pi: FakePi) {
  return pi.sentMessages.filter((message) => message.customType === "pi-workspaces.skill-hook");
}

function readRegistry(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(registryFile, "utf8")) as Record<string, Record<string, unknown>>;
}

const gentleManifest = {
  prompt: ["gentle chained phrase"],
  bash: [
    { when: "before", match: ["gh stack submit"] },
    { when: "before", match: ["gh pr create"] },
  ],
};

describe("hidden superseded skill (S12)", () => {
  it("hides gentle-ai-chained-pr by name in the primary session and mutes its bash trigger (S12)", async () => {
    // The gentle skill lives under an unrelated directory name: hiding must match by name.
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "somewhere-else/entirely");
    const ours = makeSkill("chained-pr");
    const branchPr = makeSkill("branch-pr");
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([gentle, ours, branchPr], "gentle chained phrase please");
    await pi.fire("before_agent_start", event, ctx);

    const contextSkills = event.systemPromptOptions.skills as Array<
      SkillFixture & { disableModelInvocation?: boolean }
    >;
    expect(contextSkills.map((skill) => skill.name)).toEqual([
      "gentle-ai-chained-pr",
      "chained-pr",
      "branch-pr",
    ]);
    // The superseded skill stays in the host list marked disableModelInvocation so Pi omits
    // it from <available_skills> and Gentle Shell drops its on-disk duplicate instead of
    // re-advertising a skill removed from the list. The host object is never mutated.
    expect(contextSkills[0]).toMatchObject({
      name: "gentle-ai-chained-pr",
      filePath: gentle.filePath,
      disableModelInvocation: true,
    });
    expect(contextSkills[0]).not.toBe(gentle);
    expect(Object.hasOwn(gentle, "disableModelInvocation")).toBe(false);
    expect(contextSkills[1]).toBe(ours);
    expect(contextSkills[2]).toBe(branchPr);
    // Its prompt trigger is muted too: no reminder for the hidden skill.
    expect(skillHookMessages(pi)).toHaveLength(0);
    // Its pretool bash triggers no longer refuse calls.
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "hidden-1")).toBeUndefined();
    expect(await fireBash(pi, ctx, "gh pr create --title x", "hidden-2")).toBeUndefined();
    // The registry entry that owns the superseded skill (matched by name, any path) is
    // persisted as enabled:false.
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: false,
    });
    expect(readRegistry()[ours.filePath]).toMatchObject({ name: "chained-pr", enabled: true });
  });

  it("keeps gentle-ai-chained-pr visible and its trigger firing when chained-pr is absent (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const branchPr = makeSkill("branch-pr");
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([gentle, branchPr], "hello there");
    await pi.fire("before_agent_start", event, ctx);

    const contextSkills = event.systemPromptOptions.skills as SkillFixture[];
    expect(contextSkills.map((skill) => skill.name)).toEqual(["gentle-ai-chained-pr", "branch-pr"]);
    expect(contextSkills[0]).toBe(gentle);
    expect(contextSkills[1]).toBe(branchPr);
    // With our chained-pr skill absent nothing is hidden and the registry entry stays enabled.
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: true,
    });
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "visible-1")).toEqual({
      block: true,
      reason: `Read and follow the skill \`gentle-ai-chained-pr\`: \`${gentle.filePath}\``,
    });
    expect(dirname(gentle.baseDir)).toContain("skills");
  });

  it("restores the fallback prompt entry and pretool hook when chained-pr disappears (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "relocated");
    const ours = makeSkill("chained-pr");
    const { pi, ctx } = await startSession();

    await pi.fire("before_agent_start", makeBeforeStartEvent([gentle, ours], "hello"), ctx);
    expect(readRegistry()[gentle.filePath]?.enabled).toBe(false);

    const fallback = makeBeforeStartEvent([gentle], "hello");
    await pi.fire("before_agent_start", fallback, ctx);
    expect(fallback.systemPromptOptions.skills).toEqual([gentle]);
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: true,
    });
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "fallback")).toEqual({
      block: true,
      reason: `Read and follow the skill \`gentle-ai-chained-pr\`: \`${gentle.filePath}\``,
    });
  });

  it("hides gentle-ai-chained-pr in a child session without running the registry refresh (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("chained-pr");
    const branchPr = makeSkill("branch-pr");
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      const event = makeBeforeStartEvent([gentle, ours, branchPr], "gentle chained phrase");
      await pi.fire("before_agent_start", event, ctx);

      const contextSkills = event.systemPromptOptions.skills as Array<
        SkillFixture & { disableModelInvocation?: boolean }
      >;
      expect(contextSkills.map((skill) => skill.name)).toEqual([
        "gentle-ai-chained-pr",
        "chained-pr",
        "branch-pr",
      ]);
      expect(contextSkills[0]).toMatchObject({
        name: "gentle-ai-chained-pr",
        disableModelInvocation: true,
      });
      expect(contextSkills[1]).toBe(ours);
      expect(contextSkills[2]).toBe(branchPr);
      expect(existsSync(registryFile)).toBe(false);
      expect(skillHookMessages(pi)).toHaveLength(0);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("keeps chained-pr visible and hides gentle-ai-chained-pr when gh stack is unavailable (S7)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "somewhere-else/entirely");
    const ours = makeSkill("chained-pr", {
      prompt: ["our chained phrase"],
      bash: [{ when: "before", match: ["ours-special-command"] }],
    });
    const branchPr = makeSkill("branch-pr");
    const { pi, ctx } = await startSession();

    // Phase 1 (gh stack available): ours hides gentle and disables its registry entry.
    await pi.fire(
      "before_agent_start",
      makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
      ctx,
    );
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: false,
    });

    // Phase 2 (gh stack unavailable): ours stays visible (it also covers single PRs, S7)
    // and gentle stays hidden, with its registry entry still disabled.
    setGhStackProbeForTests(() => false);
    const event = makeBeforeStartEvent([gentle, ours, branchPr], "hello");
    await pi.fire("before_agent_start", event, ctx);

    const contextSkills = event.systemPromptOptions.skills as Array<
      SkillFixture & { disableModelInvocation?: boolean }
    >;
    expect(contextSkills.map((skill) => skill.name)).toEqual([
      "gentle-ai-chained-pr",
      "chained-pr",
      "branch-pr",
    ]);
    // Ours is untouched; gentle stays in the host list marked disableModelInvocation.
    expect(contextSkills[1]).toBe(ours);
    expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
    expect(contextSkills[0]).toMatchObject({
      name: "gentle-ai-chained-pr",
      disableModelInvocation: true,
    });
    expect(contextSkills[0]).not.toBe(gentle);
    expect(contextSkills[2]).toBe(branchPr);
    // Gentle's registry entry stays enabled:false; ours triggers fire, gentle's are muted.
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: false,
    });
    expect(skillHookMessages(pi)).toHaveLength(0);
    expect(await fireBash(pi, ctx, "ours-special-command --go", "s7-ours")).toEqual({
      block: true,
      reason: `Read and follow the skill \`chained-pr\`: \`${ours.filePath}\``,
    });
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "s7-gentle")).toBeUndefined();
  });

  it("keeps chained-pr visible when gh stack is unavailable even with piWorkspaces disabled (S7)", async () => {
    setGhStackProbeForTests(() => false);
    for (const child of [undefined, "1"] as const) {
      if (child === "1") process.env.GENTLE_PI_AGENTS_CHILD = "1";
      else delete process.env.GENTLE_PI_AGENTS_CHILD;
      const pi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
      const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
      const runtime = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
      try {
        const gentle = makeSkill(
          "gentle-ai-chained-pr",
          gentleManifest,
          `disabled-gentle-${child ?? "primary"}`,
        );
        const ours = makeSkill("chained-pr", { prompt: ["x"] }, `disabled-${child ?? "primary"}`);
        const event = makeBeforeStartEvent([gentle, ours], "hello");
        await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
        await pi.fire("before_agent_start", event, ctx);
        expect(runtime.state()).toBeNull();
        const skills = event.systemPromptOptions.skills as Array<
          SkillFixture & { disableModelInvocation?: boolean }
        >;
        // S7: gh stack absence never hides our skill, even when piWorkspaces is disabled;
        // the superseded skill is still hidden (name-only, no registry updates) even though
        // state is null because piWorkspaces is disabled.
        expect(skills.map((skill) => skill.name)).toEqual(["gentle-ai-chained-pr", "chained-pr"]);
        expect(skills[0]).toMatchObject({
          name: "gentle-ai-chained-pr",
          filePath: gentle.filePath,
          disableModelInvocation: true,
        });
        expect(skills[0]).not.toBe(gentle);
        expect(Object.hasOwn(gentle, "disableModelInvocation")).toBe(false);
        expect(skills[1]).toBe(ours);
        expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
        expect(existsSync(registryFile)).toBe(false);
      } finally {
        await runtime.close();
        delete process.env.GENTLE_PI_AGENTS_CHILD;
      }
    }
  });

  it("keeps chained-pr visible and hides gentle-ai-chained-pr in a child session when gh stack is unavailable (S7)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("chained-pr", { prompt: ["our chained phrase"] });
    const branchPr = makeSkill("branch-pr");
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    setGhStackProbeForTests(() => false);
    try {
      const { pi, ctx } = await startSession();
      const event = makeBeforeStartEvent([gentle, ours, branchPr], "our chained phrase");
      await pi.fire("before_agent_start", event, ctx);

      const contextSkills = event.systemPromptOptions.skills as Array<
        SkillFixture & { disableModelInvocation?: boolean }
      >;
      expect(contextSkills.map((skill) => skill.name)).toEqual([
        "gentle-ai-chained-pr",
        "chained-pr",
        "branch-pr",
      ]);
      // S7: ours stays visible in the child too; only the superseded skill is hidden.
      expect(contextSkills[1]).toBe(ours);
      expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
      expect(contextSkills[0]).toMatchObject({
        name: "gentle-ai-chained-pr",
        disableModelInvocation: true,
      });
      expect(contextSkills[0]).not.toBe(gentle);
      expect(contextSkills[2]).toBe(branchPr);
      expect(existsSync(registryFile)).toBe(false);
      expect(skillHookMessages(pi)).toHaveLength(0);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("keeps gentle-ai-chained-pr visible in a child session when chained-pr is absent (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const branchPr = makeSkill("branch-pr");
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      const event = makeBeforeStartEvent([gentle, branchPr], "hello");
      await pi.fire("before_agent_start", event, ctx);
      const contextSkills = event.systemPromptOptions.skills as SkillFixture[];
      expect(contextSkills.map((skill) => skill.name)).toEqual([
        "gentle-ai-chained-pr",
        "branch-pr",
      ]);
      expect(contextSkills[0]).toBe(gentle);
      expect(existsSync(registryFile)).toBe(false);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });
});

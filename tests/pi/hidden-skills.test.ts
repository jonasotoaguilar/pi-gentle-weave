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
  // Deterministic availability: unit tests never spawn a real `gh`. The seam is
  // set to false in individual tests to prove the hiding toggle ignores it.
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

function seedRegistry(entries: Record<string, unknown>): void {
  mkdirSync(dirname(registryFile), { recursive: true });
  writeFileSync(registryFile, `${JSON.stringify(entries, null, 2)}\n`);
}

function registryEntry(skill: SkillFixture, pretoolBash: string[]): Record<string, unknown> {
  return {
    name: skill.name,
    enabled: true,
    available: true,
    path: skill.filePath,
    hooks: { enabled: true, prompt: [], pretool: { bash: pretoolBash }, posttool: {} },
  };
}

const gentleManifest = {
  prompt: ["gentle chained phrase"],
  bash: [
    { when: "before", match: ["gh stack submit"] },
    { when: "before", match: ["gh pr create"] },
  ],
};

const gentleBranchManifest = {
  prompt: ["gentle branch phrase"],
  bash: [{ when: "before", match: ["gentle-branch-special"] }],
};

describe("hidden superseded skill (S12)", () => {
  it("hides both superseded skills by name in the primary session and mutes their triggers (S12)", async () => {
    // The gentle skills live under unrelated directory names: hiding must match by name.
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "somewhere-else/entirely");
    const ours = makeSkill("pr-strategy");
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest, "elsewhere-entirely");
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([gentle, ours, branchPr], "gentle chained phrase please");
    await pi.fire("before_agent_start", event, ctx);

    const contextSkills = event.systemPromptOptions.skills as Array<
      SkillFixture & { disableModelInvocation?: boolean }
    >;
    expect(contextSkills.map((skill) => skill.name)).toEqual([
      "gentle-ai-chained-pr",
      "pr-strategy",
      "gentle-ai-branch-pr",
    ]);
    // Each superseded skill stays in the host list marked disableModelInvocation so Pi omits
    // it from <available_skills> and Gentle Shell drops its on-disk duplicate instead of
    // re-advertising a skill removed from the list. The host objects are never mutated.
    expect(contextSkills[0]).toMatchObject({
      name: "gentle-ai-chained-pr",
      filePath: gentle.filePath,
      disableModelInvocation: true,
    });
    expect(contextSkills[0]).not.toBe(gentle);
    expect(Object.hasOwn(gentle, "disableModelInvocation")).toBe(false);
    expect(contextSkills[1]).toBe(ours);
    expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
    expect(contextSkills[2]).toMatchObject({
      name: "gentle-ai-branch-pr",
      filePath: branchPr.filePath,
      disableModelInvocation: true,
    });
    expect(contextSkills[2]).not.toBe(branchPr);
    expect(Object.hasOwn(branchPr, "disableModelInvocation")).toBe(false);
    // Their prompt triggers are muted too: no reminder for the hidden skills.
    expect(skillHookMessages(pi)).toHaveLength(0);
    // Their pretool bash triggers no longer refuse calls.
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "hidden-1")).toBeUndefined();
    expect(await fireBash(pi, ctx, "gh pr create --title x", "hidden-2")).toBeUndefined();
    expect(await fireBash(pi, ctx, "gentle-branch-special --go", "hidden-3")).toBeUndefined();
    // The registry entries that own the superseded skills (matched by name, any path) are
    // persisted as enabled:false; ours stays enabled:true.
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: false,
    });
    expect(readRegistry()[branchPr.filePath]).toMatchObject({
      name: "gentle-ai-branch-pr",
      enabled: false,
    });
    expect(readRegistry()[ours.filePath]).toMatchObject({ name: "pr-strategy", enabled: true });
  });

  it("keeps both superseded skills visible and their triggers firing when pr-strategy is absent (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    const { pi, ctx } = await startSession();

    const event = makeBeforeStartEvent([gentle, branchPr], "hello there");
    await pi.fire("before_agent_start", event, ctx);

    const contextSkills = event.systemPromptOptions.skills as SkillFixture[];
    expect(contextSkills.map((skill) => skill.name)).toEqual([
      "gentle-ai-chained-pr",
      "gentle-ai-branch-pr",
    ]);
    expect(contextSkills[0]).toBe(gentle);
    expect(contextSkills[1]).toBe(branchPr);
    // With our pr-strategy skill absent nothing is hidden and the registry entries stay enabled.
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: true,
    });
    expect(readRegistry()[branchPr.filePath]).toMatchObject({
      name: "gentle-ai-branch-pr",
      enabled: true,
    });
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "visible-1")).toEqual({
      block: true,
      reason: `Read and follow the skill \`gentle-ai-chained-pr\`: \`${gentle.filePath}\``,
    });
    expect(await fireBash(pi, ctx, "gentle-branch-special --go", "visible-2")).toEqual({
      block: true,
      reason: `Read and follow the skill \`gentle-ai-branch-pr\`: \`${branchPr.filePath}\``,
    });
    expect(dirname(gentle.baseDir)).toContain("skills");
  });

  it("restores both fallback skills and pretool hooks when pr-strategy disappears (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "relocated");
    const ours = makeSkill("pr-strategy");
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest, "relocated-branch");
    const { pi, ctx } = await startSession();

    await pi.fire(
      "before_agent_start",
      makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
      ctx,
    );
    expect(readRegistry()[gentle.filePath]?.enabled).toBe(false);
    expect(readRegistry()[branchPr.filePath]?.enabled).toBe(false);

    const fallback = makeBeforeStartEvent([gentle, branchPr], "hello");
    await pi.fire("before_agent_start", fallback, ctx);
    expect(fallback.systemPromptOptions.skills).toEqual([gentle, branchPr]);
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: true,
    });
    expect(readRegistry()[branchPr.filePath]).toMatchObject({
      name: "gentle-ai-branch-pr",
      enabled: true,
    });
    expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "fallback")).toEqual({
      block: true,
      reason: `Read and follow the skill \`gentle-ai-chained-pr\`: \`${gentle.filePath}\``,
    });
    expect(await fireBash(pi, ctx, "gentle-branch-special --go", "fallback-2")).toEqual({
      block: true,
      reason: `Read and follow the skill \`gentle-ai-branch-pr\`: \`${branchPr.filePath}\``,
    });
  });

  it("hides both superseded skills in a child session without running the registry refresh (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("pr-strategy");
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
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
        "pr-strategy",
        "gentle-ai-branch-pr",
      ]);
      expect(contextSkills[0]).toMatchObject({
        name: "gentle-ai-chained-pr",
        disableModelInvocation: true,
      });
      expect(contextSkills[0]).not.toBe(gentle);
      expect(contextSkills[1]).toBe(ours);
      expect(contextSkills[2]).toMatchObject({
        name: "gentle-ai-branch-pr",
        disableModelInvocation: true,
      });
      expect(contextSkills[2]).not.toBe(branchPr);
      expect(existsSync(registryFile)).toBe(false);
      expect(skillHookMessages(pi)).toHaveLength(0);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("keeps pr-strategy visible and superseded skills hidden when gh stack is unavailable", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "somewhere-else/entirely");
    const ours = makeSkill("pr-strategy", {
      prompt: ["our chained phrase"],
      bash: [{ when: "before", match: ["ours-special-command"] }],
    });
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest, "branch-elsewhere");
    const { pi, ctx } = await startSession();

    // Phase 1 (gh stack available): ours hides both superseded skills and disables their
    // registry entries; ours stays enabled.
    await pi.fire(
      "before_agent_start",
      makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
      ctx,
    );
    expect(readRegistry()[gentle.filePath]).toMatchObject({
      name: "gentle-ai-chained-pr",
      enabled: false,
    });
    expect(readRegistry()[branchPr.filePath]).toMatchObject({
      name: "gentle-ai-branch-pr",
      enabled: false,
    });
    expect(readRegistry()[ours.filePath]).toMatchObject({ name: "pr-strategy", enabled: true });

    // Phase 2 (gh stack unavailable): no flip — ours stays visible/active and both
    // superseded skills stay hidden with enabled:false registry entries and muted triggers,
    // exactly as when gh stack is available (plain gh fallback covers chained PRs).
    setGhStackProbeForTests(() => false);
    try {
      const event = makeBeforeStartEvent([gentle, ours, branchPr], "hello");
      await pi.fire("before_agent_start", event, ctx);

      const contextSkills = event.systemPromptOptions.skills as Array<
        SkillFixture & { disableModelInvocation?: boolean }
      >;
      expect(contextSkills.map((skill) => skill.name)).toEqual([
        "gentle-ai-chained-pr",
        "pr-strategy",
        "gentle-ai-branch-pr",
      ]);
      // Superseded skills are the hidden clones; ours is the untouched original.
      expect(contextSkills[0]).toMatchObject({
        name: "gentle-ai-chained-pr",
        filePath: gentle.filePath,
        disableModelInvocation: true,
      });
      expect(contextSkills[0]).not.toBe(gentle);
      expect(Object.hasOwn(gentle, "disableModelInvocation")).toBe(false);
      expect(contextSkills[2]).toMatchObject({
        name: "gentle-ai-branch-pr",
        filePath: branchPr.filePath,
        disableModelInvocation: true,
      });
      expect(contextSkills[2]).not.toBe(branchPr);
      expect(Object.hasOwn(branchPr, "disableModelInvocation")).toBe(false);
      expect(contextSkills[1]).toBe(ours);
      expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
      expect(readRegistry()[gentle.filePath]).toMatchObject({
        name: "gentle-ai-chained-pr",
        enabled: false,
      });
      expect(readRegistry()[branchPr.filePath]).toMatchObject({
        name: "gentle-ai-branch-pr",
        enabled: false,
      });
      expect(readRegistry()[ours.filePath]).toMatchObject({ name: "pr-strategy", enabled: true });
      expect(skillHookMessages(pi)).toHaveLength(0);
      // Ours stays trigger-active; the superseded triggers stay muted.
      expect(await fireBash(pi, ctx, "gh stack submit --auto --open", "fb-gentle")).toBeUndefined();
      expect(await fireBash(pi, ctx, "gentle-branch-special --go", "fb-branch")).toBeUndefined();
      expect(await fireBash(pi, ctx, "ours-special-command --go", "fb-ours")).toEqual({
        block: true,
        reason: `Read and follow the skill \`pr-strategy\`: \`${ours.filePath}\``,
      });
    } finally {
      resetGhStackProbeForTests();
    }
  });

  it("keeps pr-strategy visible and superseded hidden when gh stack is unavailable even with piWorkspaces disabled", async () => {
    setGhStackProbeForTests(() => false);
    try {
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
          const branchPr = makeSkill(
            "gentle-ai-branch-pr",
            gentleBranchManifest,
            `disabled-branch-${child ?? "primary"}`,
          );
          const ours = makeSkill(
            "pr-strategy",
            { prompt: ["x"] },
            `disabled-${child ?? "primary"}`,
          );
          const event = makeBeforeStartEvent([gentle, ours, branchPr], "hello");
          await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
          await pi.fire("before_agent_start", event, ctx);
          expect(runtime.state()).toBeNull();
          const skills = event.systemPromptOptions.skills as Array<
            SkillFixture & { disableModelInvocation?: boolean }
          >;
          // gh stack absence does not flip the toggle even when piWorkspaces is disabled:
          // our pr-strategy stays visible untouched and both superseded skills stay hidden
          // (name-only, no registry updates, state still null).
          expect(skills.map((skill) => skill.name)).toEqual([
            "gentle-ai-chained-pr",
            "pr-strategy",
            "gentle-ai-branch-pr",
          ]);
          expect(skills[0]).toMatchObject({
            name: "gentle-ai-chained-pr",
            filePath: gentle.filePath,
            disableModelInvocation: true,
          });
          expect(skills[0]).not.toBe(gentle);
          expect(Object.hasOwn(gentle, "disableModelInvocation")).toBe(false);
          expect(skills[2]).toMatchObject({
            name: "gentle-ai-branch-pr",
            filePath: branchPr.filePath,
            disableModelInvocation: true,
          });
          expect(skills[2]).not.toBe(branchPr);
          expect(Object.hasOwn(branchPr, "disableModelInvocation")).toBe(false);
          expect(skills[1]).toBe(ours);
          expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
          expect(existsSync(registryFile)).toBe(false);
        } finally {
          await runtime.close();
          delete process.env.GENTLE_PI_AGENTS_CHILD;
        }
      }
    } finally {
      resetGhStackProbeForTests();
    }
  });

  it("keeps pr-strategy visible and superseded skills hidden in a child session when gh stack is unavailable", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("pr-strategy", { prompt: ["our chained phrase"] });
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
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
        "pr-strategy",
        "gentle-ai-branch-pr",
      ]);
      // gh stack unavailable does not flip the toggle in the child either: ours stays
      // visible untouched and both superseded skills stay hidden.
      expect(contextSkills[0]).toMatchObject({
        name: "gentle-ai-chained-pr",
        filePath: gentle.filePath,
        disableModelInvocation: true,
      });
      expect(contextSkills[0]).not.toBe(gentle);
      expect(Object.hasOwn(gentle, "disableModelInvocation")).toBe(false);
      expect(contextSkills[2]).toMatchObject({
        name: "gentle-ai-branch-pr",
        filePath: branchPr.filePath,
        disableModelInvocation: true,
      });
      expect(contextSkills[2]).not.toBe(branchPr);
      expect(Object.hasOwn(branchPr, "disableModelInvocation")).toBe(false);
      expect(contextSkills[1]).toBe(ours);
      expect(Object.hasOwn(ours, "disableModelInvocation")).toBe(false);
      expect(existsSync(registryFile)).toBe(false);
      expect(skillHookMessages(pi)).toHaveLength(0);
    } finally {
      resetGhStackProbeForTests();
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("keeps both superseded skills visible in a child session when pr-strategy is absent (S12)", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      const event = makeBeforeStartEvent([gentle, branchPr], "hello");
      await pi.fire("before_agent_start", event, ctx);
      const contextSkills = event.systemPromptOptions.skills as SkillFixture[];
      expect(contextSkills.map((skill) => skill.name)).toEqual([
        "gentle-ai-chained-pr",
        "gentle-ai-branch-pr",
      ]);
      expect(contextSkills[0]).toBe(gentle);
      expect(contextSkills[1]).toBe(branchPr);
      expect(existsSync(registryFile)).toBe(false);
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("never fires hidden superseded triggers in a child built from the read-only registry when the host catalog is empty", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("pr-strategy", {
      bash: [{ when: "before", match: ["ours-child-cmd"] }],
    });
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    const keeper = makeSkill("child-keeper");
    seedRegistry({
      [gentle.filePath]: registryEntry(gentle, ["gh stack submit"]),
      [ours.filePath]: registryEntry(ours, ["ours-child-cmd"]),
      [branchPr.filePath]: registryEntry(branchPr, ["gentle-branch-special"]),
      [keeper.filePath]: registryEntry(keeper, ["keeper-child-cmd"]),
    });
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      // Gentle Shell empties the catalog in package children: skills = []. The toggle must
      // still derive from the existing registry entries.
      await pi.fire("before_agent_start", makeBeforeStartEvent([], "hello"), ctx);
      expect(await fireBash(pi, ctx, "gh stack submit --auto", "child-hidden-1")).toBeUndefined();
      expect(
        await fireBash(pi, ctx, "gentle-branch-special --go", "child-hidden-2"),
      ).toBeUndefined();
      // Ours and an unrelated keeper stay trigger-active from the same registry.
      expect(await fireBash(pi, ctx, "ours-child-cmd --go", "child-hidden-3")).toEqual({
        block: true,
        reason: `Read and follow the skill \`pr-strategy\`: \`${ours.filePath}\``,
      });
      expect(await fireBash(pi, ctx, "keeper-child-cmd --go", "child-hidden-4")).toEqual({
        block: true,
        reason: `Read and follow the skill \`child-keeper\`: \`${keeper.filePath}\``,
      });
      // The emptied catalog must not flip the persisted flags: superseded stay disabled,
      // ours and the keeper stay enabled.
      const after = readRegistry();
      expect(after[gentle.filePath]).toMatchObject({ enabled: false });
      expect(after[branchPr.filePath]).toMatchObject({ enabled: false });
      expect(after[ours.filePath]).toMatchObject({ enabled: true });
      expect(after[keeper.filePath]).toMatchObject({ enabled: true });
    } finally {
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("fires our pr-strategy trigger and mutes superseded ones in a child when gh stack is unavailable", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("pr-strategy", {
      bash: [{ when: "before", match: ["ours-child-cmd"] }],
    });
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    seedRegistry({
      [gentle.filePath]: registryEntry(gentle, ["gh stack submit"]),
      [ours.filePath]: registryEntry(ours, ["ours-child-cmd"]),
      [branchPr.filePath]: registryEntry(branchPr, ["gentle-branch-special"]),
    });
    setGhStackProbeForTests(() => false);
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const { pi, ctx } = await startSession();
      await pi.fire("before_agent_start", makeBeforeStartEvent([], "hello"), ctx);
      // gh stack unavailable does not flip the toggle from the registry alone: ours stays
      // trigger-active and both superseded skills stay muted, exactly as with gh stack.
      expect(await fireBash(pi, ctx, "gh stack submit --auto", "child-flip-2")).toBeUndefined();
      expect(await fireBash(pi, ctx, "gentle-branch-special --go", "child-flip-3")).toBeUndefined();
      expect(await fireBash(pi, ctx, "ours-child-cmd --go", "child-flip-1")).toEqual({
        block: true,
        reason: `Read and follow the skill \`pr-strategy\`: \`${ours.filePath}\``,
      });
      const after = readRegistry();
      expect(after[gentle.filePath]).toMatchObject({ enabled: false });
      expect(after[branchPr.filePath]).toMatchObject({ enabled: false });
      expect(after[ours.filePath]).toMatchObject({ enabled: true });
    } finally {
      resetGhStackProbeForTests();
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("syncs existing fallback registry entries in a delegated child", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const ours = makeSkill("pr-strategy");
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    const { pi, ctx } = await startSession();
    try {
      // No registry file exists yet: a child fire creates none.
      process.env.GENTLE_PI_AGENTS_CHILD = "1";
      await pi.fire(
        "before_agent_start",
        makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
        ctx,
      );
      expect(existsSync(registryFile)).toBe(false);
      // Primary fire creates the registry rows with both superseded skills enabled.
      delete process.env.GENTLE_PI_AGENTS_CHILD;
      await pi.fire("before_agent_start", makeBeforeStartEvent([gentle, branchPr], "hello"), ctx);
      expect(readRegistry()[gentle.filePath]).toMatchObject({ enabled: true });
      expect(readRegistry()[branchPr.filePath]).toMatchObject({ enabled: true });
      // In a delegated child with gh stack available both entries sync to disabled.
      process.env.GENTLE_PI_AGENTS_CHILD = "1";
      await pi.fire(
        "before_agent_start",
        makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
        ctx,
      );
      expect(readRegistry()[gentle.filePath]).toMatchObject({ enabled: false });
      expect(readRegistry()[branchPr.filePath]).toMatchObject({ enabled: false });
      // With gh stack unavailable the child keeps both disabled (no flip).
      setGhStackProbeForTests(() => false);
      await pi.fire(
        "before_agent_start",
        makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
        ctx,
      );
      expect(readRegistry()[gentle.filePath]).toMatchObject({ enabled: false });
      expect(readRegistry()[branchPr.filePath]).toMatchObject({ enabled: false });
    } finally {
      resetGhStackProbeForTests();
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
  });

  it("syncs existing fallback registry entries in a piWorkspaces-disabled session", async () => {
    const gentle = makeSkill("gentle-ai-chained-pr", gentleManifest, "disabled-sync-gentle");
    const ours = makeSkill("pr-strategy", undefined, "disabled-sync-ours");
    const branchPr = makeSkill("gentle-ai-branch-pr", gentleBranchManifest, "disabled-sync-branch");
    const disabledCtx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    // No registry file exists yet: a disabled-session fire creates none.
    const absentPi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
    const absent = install(absentPi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    try {
      await absentPi.fire(
        "session_start",
        { type: "session_start", reason: "startup" },
        disabledCtx,
      );
      await absentPi.fire(
        "before_agent_start",
        makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
        disabledCtx,
      );
      expect(absent.state()).toBeNull();
      expect(existsSync(registryFile)).toBe(false);
    } finally {
      await absent.close();
    }
    // Primary fire creates the registry rows with both superseded skills enabled.
    const { pi, ctx } = await startSession();
    await pi.fire("before_agent_start", makeBeforeStartEvent([gentle, branchPr], "hello"), ctx);
    expect(readRegistry()[gentle.filePath]).toMatchObject({ enabled: true });
    expect(readRegistry()[branchPr.filePath]).toMatchObject({ enabled: true });
    await installed?.close();
    installed = null;
    // A disabled session (state null) still syncs the existing entries for this turn.
    const disabledPi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
    const disabled = install(disabledPi, {
      stateDir: fixture.stateDir,
      mergeCycle: async () => null,
    });
    try {
      await disabledPi.fire(
        "session_start",
        { type: "session_start", reason: "startup" },
        disabledCtx,
      );
      expect(disabled.state()).toBeNull();
      await disabledPi.fire(
        "before_agent_start",
        makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
        disabledCtx,
      );
      expect(readRegistry()[gentle.filePath]).toMatchObject({ enabled: false });
      expect(readRegistry()[branchPr.filePath]).toMatchObject({ enabled: false });
      setGhStackProbeForTests(() => false);
      await disabledPi.fire(
        "before_agent_start",
        makeBeforeStartEvent([gentle, ours, branchPr], "hello"),
        disabledCtx,
      );
      // With gh stack unavailable the disabled session keeps both disabled (no flip).
      expect(readRegistry()[gentle.filePath]).toMatchObject({ enabled: false });
      expect(readRegistry()[branchPr.filePath]).toMatchObject({ enabled: false });
    } finally {
      resetGhStackProbeForTests();
      await disabled.close();
    }
  });

  it("does not re-enable superseded entries when the child catalog is empty", async () => {
    const ours = makeSkill("pr-strategy");
    const legacy = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const branch = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    seedRegistry({
      [ours.filePath]: registryEntry(ours, []),
      [legacy.filePath]: { ...registryEntry(legacy, []), enabled: false },
      [branch.filePath]: { ...registryEntry(branch, []), enabled: false },
    });
    const before = readFileSync(registryFile, "utf8");
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    const { pi, ctx } = await startSession();
    await pi.fire("before_agent_start", makeBeforeStartEvent([], "hello"), ctx);
    expect(readFileSync(registryFile, "utf8")).toBe(before);
  });

  it("keeps child fallbacks visible when pr-strategy is retained but unavailable", async () => {
    const ours = makeSkill("pr-strategy");
    const legacy = makeSkill("gentle-ai-chained-pr", gentleManifest);
    const branch = makeSkill("gentle-ai-branch-pr", gentleBranchManifest);
    seedRegistry({
      [ours.filePath]: { ...registryEntry(ours, []), available: false },
      [legacy.filePath]: registryEntry(legacy, []),
      [branch.filePath]: registryEntry(branch, []),
    });
    const before = readFileSync(registryFile, "utf8");
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    const { pi, ctx } = await startSession();
    const event = makeBeforeStartEvent([legacy, branch], "hello");
    await pi.fire("before_agent_start", event, ctx);
    expect(event.systemPromptOptions.skills).toEqual([legacy, branch]);
    expect(readFileSync(registryFile, "utf8")).toBe(before);
  });

  it("does not run a hidden host skill's hook in a child", async () => {
    const skill = makeSkill("host-hidden");
    seedRegistry({ [skill.filePath]: registryEntry(skill, ["host-hidden-probe"]) });
    const before = readFileSync(registryFile, "utf8");
    const hidden = { ...skill, disableModelInvocation: true };
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    const { pi, ctx } = await startSession();
    await pi.fire("before_agent_start", makeBeforeStartEvent([hidden], "hello"), ctx);
    expect(await fireBash(pi, ctx, "host-hidden-probe", "hidden-1")).toBeUndefined();
    expect(readFileSync(registryFile, "utf8")).toBe(before);
  });
});

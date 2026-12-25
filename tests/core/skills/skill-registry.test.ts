import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyScope,
  discoverSkillEntries,
  entryForPath,
  formatRegistry,
  globalRegistryFile,
  isSkillEnabled,
  isSkillHooksEnabled,
  legacyCatalogFile,
  listRegistryEntries,
  manifestsOfRegistry,
  parseRegistry,
  projectRegistryFile,
  readRegistryText,
  SKILLS_FILE_ENV,
  setProjectEnabledOverride,
  setProjectHooksOverride,
  setSkillFlag,
  updateSkillRegistries,
  writeRegistryFile,
} from "../../../lib/skills/skill-registry.ts";
import type { SkillEntry, TriggerManifest } from "../../../lib/skills/skill-triggers.ts";
import { emptyManifest } from "../../../lib/skills/skill-triggers.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "skill-registry-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(baseDir: string, name: string | null, extraFrontmatter = ""): string {
  mkdirSync(baseDir, { recursive: true });
  const file = path.join(baseDir, "SKILL.md");
  const nameLine = name === null ? "" : `name: ${name}\n`;
  writeFileSync(file, `---\n${nameLine}${extraFrontmatter}---\n# Body\n`);
  return file;
}

function writeStandalone(file: string, name: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${name}\n---\n# Body\n`);
}

function writeManifest(baseDir: string, manifest: Record<string, unknown>): void {
  mkdirSync(path.join(baseDir, "hooks"), { recursive: true });
  writeFileSync(path.join(baseDir, "hooks", "triggers.json"), JSON.stringify(manifest));
}

function manifestWith(overrides: Partial<TriggerManifest> = {}): TriggerManifest {
  return { ...emptyManifest(), ...overrides };
}

function loadedSkill(overrides: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: "loaded-one",
    filePath: "/ext/loaded-one/SKILL.md",
    baseDir: "/ext/loaded-one",
    ...overrides,
  };
}

interface UpdateFixture {
  cwd: string;
  home: string;
  globalFile: string;
  projectFile: string;
}

function updateFixture(): UpdateFixture {
  const cwd = path.join(tempDir(), "cwd");
  const home = path.join(tempDir(), "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  return {
    cwd,
    home,
    globalFile: path.join(home, ".pi", "skills", "skills.json"),
    projectFile: path.join(cwd, ".pi", "skills", "skills.json"),
  };
}

describe("registry file paths (S1, S8)", () => {
  it("globalRegistryFile prefers explicit, then trimmed env, then ~/.pi/skills/skills.json", () => {
    const home = tempDir();
    vi.stubEnv("HOME", home);
    vi.stubEnv(SKILLS_FILE_ENV, "  /tmp/from-env/skills.json  ");
    expect(SKILLS_FILE_ENV).toBe("PI_WORKSPACES_SKILLS_FILE");
    expect(globalRegistryFile({ file: "/tmp/explicit.json" })).toBe("/tmp/explicit.json");
    expect(globalRegistryFile()).toBe("/tmp/from-env/skills.json");
    vi.stubEnv(SKILLS_FILE_ENV, "   ");
    expect(globalRegistryFile()).toBe(path.join(home, ".pi", "skills", "skills.json"));
  });

  it("projectRegistryFile and legacyCatalogFile resolve under cwd and home", () => {
    const home = tempDir();
    vi.stubEnv("HOME", home);
    expect(projectRegistryFile("/work/proj")).toBe("/work/proj/.pi/skills/skills.json");
    expect(legacyCatalogFile()).toBe(path.join(home, ".agents", "hooks.json"));
  });

  it("global and project registries follow Pi's isolated config root (gentle-shell home)", () => {
    const home = tempDir();
    const cwd = path.join(home, "proj");
    vi.stubEnv("HOME", home);
    vi.stubEnv(SKILLS_FILE_ENV, "");
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, ".gentle-shell", "agent"));
    expect(globalRegistryFile()).toBe(path.join(home, ".gentle-shell", "skills", "skills.json"));
    expect(projectRegistryFile(cwd)).toBe(path.join(cwd, ".gentle-shell", "skills", "skills.json"));
    // Explicit file and env override still win.
    vi.stubEnv(SKILLS_FILE_ENV, "/tmp/from-env/skills.json");
    expect(globalRegistryFile()).toBe("/tmp/from-env/skills.json");
    expect(globalRegistryFile({ file: "/tmp/explicit.json" })).toBe("/tmp/explicit.json");
  });

  it("keeps the .pi layout for a normal Pi or an agent dir outside a dot-directory", () => {
    const home = tempDir();
    vi.stubEnv("HOME", home);
    vi.stubEnv(SKILLS_FILE_ENV, "");
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent"));
    expect(globalRegistryFile()).toBe(path.join(home, ".pi", "skills", "skills.json"));
    expect(projectRegistryFile("/work/proj")).toBe("/work/proj/.pi/skills/skills.json");
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, "custom", "agent"));
    expect(globalRegistryFile()).toBe(path.join(home, ".pi", "skills", "skills.json"));
    expect(projectRegistryFile("/work/proj")).toBe("/work/proj/.pi/skills/skills.json");
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    expect(globalRegistryFile()).toBe(path.join(home, ".pi", "skills", "skills.json"));
  });

  it("updateSkillRegistries writes the gentle-shell registries when Pi is isolated there", () => {
    const home = tempDir();
    const cwd = path.join(home, "proj");
    vi.stubEnv("HOME", home);
    vi.stubEnv(SKILLS_FILE_ENV, "");
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, ".gentle-shell", "agent"));
    const projectSkill = writeSkill(path.join(cwd, ".pi", "skills", "proj-skill"), "proj-skill");
    const globalSkill = writeSkill(path.join(home, ".pi", "skills", "glob-skill"), "glob-skill");
    const result = updateSkillRegistries({
      cwd,
      loadedSkills: [
        { name: "proj-skill", filePath: projectSkill, baseDir: path.dirname(projectSkill) },
        { name: "glob-skill", filePath: globalSkill, baseDir: path.dirname(globalSkill) },
      ],
      legacyFile: null,
    });
    expect(existsSync(path.join(home, ".gentle-shell", "skills", "skills.json"))).toBe(true);
    expect(existsSync(path.join(cwd, ".gentle-shell", "skills", "skills.json"))).toBe(true);
    expect(existsSync(path.join(home, ".pi", "skills", "skills.json"))).toBe(false);
    expect(existsSync(path.join(cwd, ".pi", "skills", "skills.json"))).toBe(false);
    expect(Object.keys(result.project ?? {})).toHaveLength(1);
    expect(Object.keys(result.global ?? {})).toHaveLength(1);
  });
});

describe("parseRegistry / formatRegistry / read+write (S2, S11)", () => {
  it("parses only JSON plain objects and formats with 2-space JSON + trailing newline", () => {
    expect(parseRegistry('{"a":1}')).toEqual({ a: 1 });
    expect(parseRegistry("[1]")).toBeNull();
    expect(parseRegistry("{bad")).toBeNull();
    expect(parseRegistry(null)).toBeNull();
    expect(parseRegistry(undefined)).toBeNull();
    expect(formatRegistry({ a: { enabled: true } })).toBe(
      '{\n  "a": {\n    "enabled": true\n  }\n}\n',
    );
  });

  it("reads bounded regular files only and writes atomically without temp leftovers", () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "skills.json");
    expect(readRegistryText(file)).toBeNull();
    expect(writeRegistryFile(file, "{}\n")).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    expect(readRegistryText(file)).toBe("{}\n");
    expect(readRegistryText(dir)).toBeNull();
    writeFileSync(path.join(dir, "big.json"), "x".repeat(256 * 1024 + 1));
    expect(readRegistryText(path.join(dir, "big.json"))).toBeNull();
    expect(writeRegistryFile(dir, "{}")).toBe(false);
  });
});

describe("classifyScope (S8)", () => {
  it("is project inside <cwd>/.pi/skills or <cwd>/.agents/skills, else global", () => {
    const cwd = "/work/proj";
    expect(classifyScope(path.join(cwd, ".pi/skills/a/SKILL.md"), cwd)).toBe("project");
    expect(classifyScope(path.join(cwd, ".agents/skills/b.md"), cwd)).toBe("project");
    expect(classifyScope(path.join(cwd, "src/SKILL.md"), cwd)).toBe("global");
    expect(classifyScope("/elsewhere/.pi/skills/a/SKILL.md", cwd)).toBe("global");
    expect(classifyScope(path.join(cwd, ".pi/other/SKILL.md"), cwd)).toBe("global");
  });
});

describe("listRegistryEntries / entryForPath / isSkillEnabled (S2, S4)", () => {
  it("normalizes well-formed entries with defaults and skips malformed ones", () => {
    const doc = {
      "/a/SKILL.md": { name: "a", path: "/a/SKILL.md" },
      "/b/SKILL.md": {
        name: "b",
        path: "/b/SKILL.md",
        enabled: "yes",
        available: 1,
        hooks: {
          enabled: "no",
          prompt: "bad",
          readFirst: ["comments_audit"],
          pretool: { bash: ["run"], shell: ["skip"], read: "bad" },
          posttool: ["bad"],
          extra: 1,
        },
      },
      "/c/SKILL.md": { path: "/c/SKILL.md" },
      "/d/SKILL.md": { name: "d", path: "" },
      "/e/SKILL.md": "hand-written",
    };
    expect(listRegistryEntries(doc)).toEqual([
      {
        name: "a",
        enabled: true,
        available: false,
        path: "/a/SKILL.md",
        hooks: { enabled: true, prompt: [], pretool: {}, posttool: {}, readFirst: [] },
      },
      {
        name: "b",
        enabled: true,
        available: false,
        path: "/b/SKILL.md",
        hooks: {
          enabled: true,
          prompt: [],
          pretool: { bash: ["run"] },
          posttool: {},
          readFirst: ["comments_audit"],
        },
      },
    ]);
    expect(listRegistryEntries(null)).toEqual([]);
    expect(entryForPath(doc, "/a/./SKILL.md")?.name).toBe("a");
    expect(entryForPath(doc, "/missing/SKILL.md")).toBeNull();
    expect(entryForPath(null, "/a/SKILL.md")).toBeNull();
  });

  it("isSkillEnabled is false only for an existing entry with enabled === false", () => {
    const off = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", enabled: false } };
    const on = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", enabled: true } };
    const minimal = { "/a/SKILL.md": { enabled: false } };
    expect(isSkillEnabled([off], "/a/SKILL.md")).toBe(false);
    expect(isSkillEnabled([minimal], "/a/SKILL.md")).toBe(false);
    expect(isSkillEnabled([on], "/a/SKILL.md")).toBe(true);
    expect(isSkillEnabled([null, undefined], "/a/SKILL.md")).toBe(true);
    expect(isSkillEnabled([], "/a/SKILL.md")).toBe(true);
    expect(isSkillEnabled([on, off], "/a/SKILL.md")).toBe(false);
  });

  it("isSkillEnabled lets a later document's boolean win: project override beats global (S5)", () => {
    const off = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", enabled: false } };
    const on = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", enabled: true } };
    const nonBoolean = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", enabled: "yes" } };
    const noEntry = { "/b/SKILL.md": { name: "b", path: "/b/SKILL.md", enabled: false } };
    expect(isSkillEnabled([off, on], "/a/SKILL.md")).toBe(true);
    expect(isSkillEnabled([on, off], "/a/SKILL.md")).toBe(false);
    expect(isSkillEnabled([off, {}], "/a/SKILL.md")).toBe(false);
    expect(isSkillEnabled([off, noEntry], "/a/SKILL.md")).toBe(false);
    expect(isSkillEnabled([off, nonBoolean], "/a/SKILL.md")).toBe(false);
    expect(isSkillEnabled([on, nonBoolean], "/a/SKILL.md")).toBe(true);
    expect(isSkillEnabled([null, on], "/a/SKILL.md")).toBe(true);
    expect(isSkillEnabled([null, off], "/a/SKILL.md")).toBe(false);
  });

  it("manifestsOfRegistry uses effective enabled with hooks/available from the owning entry (S5)", () => {
    const skillPath = "/ext/alpha/SKILL.md";
    const globalEntry = {
      name: "alpha",
      enabled: true,
      available: true,
      path: skillPath,
      hooks: {
        enabled: true,
        prompt: ["alpha phrase"],
        pretool: { bash: ["alpha-cmd"] },
        posttool: {},
      },
    };
    const globalDoc = { [skillPath]: globalEntry };
    const overrideOff = { [skillPath]: { name: "alpha", path: skillPath, enabled: false } };
    const overrideOn = { [skillPath]: { name: "alpha", path: skillPath, enabled: true } };
    const globalOff = { [skillPath]: { ...globalEntry, enabled: false } };
    expect(manifestsOfRegistry([globalDoc, overrideOff]).alpha).toBeUndefined();
    expect(manifestsOfRegistry([globalOff, overrideOn]).alpha?.prompt).toEqual(["alpha phrase"]);
    expect(manifestsOfRegistry([globalOff, overrideOff]).alpha).toBeUndefined();
  });

  it("isSkillHooksEnabled lets a later document's boolean win: project hooks override beats global", () => {
    const off = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", hooks: { enabled: false } } };
    const on = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", hooks: { enabled: true } } };
    const nonBoolean = {
      "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", hooks: { enabled: "yes" } },
    };
    const noEntry = {
      "/b/SKILL.md": { name: "b", path: "/b/SKILL.md", hooks: { enabled: false } },
    };
    const noHooks = { "/a/SKILL.md": { name: "a", path: "/a/SKILL.md" } };
    expect(isSkillHooksEnabled([on, off], "/a/SKILL.md")).toBe(false);
    expect(isSkillHooksEnabled([off, on], "/a/SKILL.md")).toBe(true);
    expect(isSkillHooksEnabled([off, {}], "/a/SKILL.md")).toBe(false);
    expect(isSkillHooksEnabled([off, noEntry], "/a/SKILL.md")).toBe(false);
    expect(isSkillHooksEnabled([off, nonBoolean], "/a/SKILL.md")).toBe(false);
    expect(isSkillHooksEnabled([on, nonBoolean], "/a/SKILL.md")).toBe(true);
    expect(isSkillHooksEnabled([off, noHooks], "/a/SKILL.md")).toBe(false);
    expect(isSkillHooksEnabled([null, on], "/a/SKILL.md")).toBe(true);
    expect(isSkillHooksEnabled([null, off], "/a/SKILL.md")).toBe(false);
    expect(isSkillHooksEnabled([null, undefined], "/a/SKILL.md")).toBe(true);
    expect(isSkillHooksEnabled([], "/a/SKILL.md")).toBe(true);
    // A bare minimal entry whose hooks flag normalizeEntry would default to true still counts raw.
    expect(
      isSkillHooksEnabled(
        [{ "/a/SKILL.md": { name: "a", path: "/a/SKILL.md", hooks: { enabled: false } } }],
        "/a/SKILL.md",
      ),
    ).toBe(false);
  });

  it("manifestsOfRegistry gates on composed hooks: a minimal project hooks override excludes the global candidate", () => {
    const skillPath = "/ext/alpha/SKILL.md";
    const globalEntry = {
      name: "alpha",
      enabled: true,
      available: true,
      path: skillPath,
      hooks: {
        enabled: true,
        prompt: ["alpha phrase"],
        pretool: { bash: ["alpha-cmd"] },
        posttool: {},
      },
    };
    const globalDoc = { [skillPath]: globalEntry };
    const hooksOff = { [skillPath]: { name: "alpha", path: skillPath, hooks: { enabled: false } } };
    const hooksOn = { [skillPath]: { name: "alpha", path: skillPath, hooks: { enabled: true } } };
    const globalHooksOff = {
      [skillPath]: { ...globalEntry, hooks: { ...globalEntry.hooks, enabled: false } },
    };
    // Project off excludes the manifest; the global candidate itself stays available.
    expect(manifestsOfRegistry([globalDoc, hooksOff]).alpha).toBeUndefined();
    expect(globalDoc[skillPath].available).toBe(true);
    expect(globalDoc[skillPath].hooks.enabled).toBe(true);
    // The same candidate fires again with the project override on.
    expect(manifestsOfRegistry([globalDoc, hooksOn]).alpha?.prompt).toEqual(["alpha phrase"]);
    // Project true wins over global false: the candidate need not itself carry hooks.enabled true.
    expect(manifestsOfRegistry([globalHooksOff, hooksOn]).alpha?.prompt).toEqual(["alpha phrase"]);
    expect(manifestsOfRegistry([globalHooksOff, hooksOff]).alpha).toBeUndefined();
    // enabled:false / available:false keep disabling hooks even with a project hooks-on override.
    const globalOff = { [skillPath]: { ...globalEntry, enabled: false } };
    const globalGone = { [skillPath]: { ...globalEntry, available: false } };
    expect(manifestsOfRegistry([globalOff, hooksOn]).alpha).toBeUndefined();
    expect(manifestsOfRegistry([globalGone, hooksOn]).alpha).toBeUndefined();
  });
});

describe("manifestsOfRegistry (S5, S6, S11)", () => {
  const doc = {
    "/good/SKILL.md": {
      name: "good",
      enabled: true,
      available: true,
      path: "/good/SKILL.md",
      extraTop: "tolerated",
      hooks: {
        enabled: true,
        prompt: ["pr"],
        readFirst: ["comments_audit"],
        pretool: { bash: ["git push"], shell: ["ignored"], read: "bad" },
        posttool: { edit: ["src/**"] },
      },
    },
    "/off/SKILL.md": {
      name: "off",
      enabled: false,
      available: true,
      path: "/off/SKILL.md",
      hooks: { enabled: true, prompt: ["x"] },
    },
    "/gone/SKILL.md": {
      name: "gone",
      enabled: true,
      available: false,
      path: "/gone/SKILL.md",
      hooks: { enabled: true, prompt: ["x"] },
    },
    "/hooks-off/SKILL.md": {
      name: "hooks-off",
      enabled: true,
      available: true,
      path: "/hooks-off/SKILL.md",
      hooks: { enabled: false, prompt: ["x"] },
    },
    "/partial/SKILL.md": {
      name: "partial",
      enabled: true,
      available: true,
      path: "/partial/SKILL.md",
      hooks: { enabled: true, prompt: "bad", pretool: { bash: "bad", read: ["ok"] } },
    },
  };

  it("filters by enabled/available/hooks.enabled and maps pretool->before, posttool->after", () => {
    const manifests = manifestsOfRegistry([doc]);
    expect(Object.keys(manifests).sort()).toEqual(["good", "partial"]);
    expect(manifests.good).toEqual({
      bash: [{ when: "before", match: ["git push"] }],
      read: [],
      write: [],
      edit: [{ when: "after", match: ["src/**"] }],
      prompt: ["pr"],
      readFirst: ["comments_audit"],
    });
    // Malformed prompt/list are skipped, valid siblings survive.
    expect(manifests.partial).toEqual({
      bash: [],
      read: [{ when: "before", match: ["ok"] }],
      write: [],
      edit: [],
      prompt: [],
      readFirst: [],
    });
    expect(manifestsOfRegistry([null, undefined])).toEqual({});
    expect(manifestsOfRegistry([])).toEqual({});
  });
});

describe("discoverSkillEntries (S7, S8)", () => {
  it("mirrors Pi discovery: SKILL.md dirs stop recursion, root .md standalone, sorted, scoped", () => {
    const base = tempDir();
    const projectRoot = path.join(base, "proj-skills");
    const globalRoot = path.join(base, "global-skills");

    const alphaDir = path.join(projectRoot, "alpha");
    writeSkill(alphaDir, "alpha");
    // Inside a skill dir: never recursed into.
    writeSkill(path.join(alphaDir, "inner"), "inner");

    writeSkill(path.join(projectRoot, "group", "gamma"), "gamma");
    // A .md inside a subdirectory is not a standalone skill (only root .md files are).
    writeStandalone(path.join(projectRoot, "group", "nested.md"), "nested");
    writeStandalone(path.join(projectRoot, "solo.md"), "solo");
    // No frontmatter name: skipped.
    writeSkill(path.join(projectRoot, "noname"), null);
    // Skipped trees.
    writeSkill(path.join(projectRoot, "node_modules", "junk"), "junk");
    writeSkill(path.join(projectRoot, ".git", "thing"), "thing");
    writeSkill(path.join(globalRoot, "globalone"), '"global-one"');

    const found = discoverSkillEntries({
      cwd: base,
      roots: { project: [projectRoot], global: [globalRoot] },
      home: base,
    });
    expect(found.map((f) => [f.entry.name, f.scope])).toEqual([
      ["alpha", "project"],
      ["gamma", "project"],
      ["solo", "project"],
      ["global-one", "global"],
    ]);
    const alpha = found[0];
    expect(alpha?.entry.filePath).toBe(path.join(alphaDir, "SKILL.md"));
    expect(alpha?.entry.baseDir).toBe(alphaDir);
    const solo = found.find((f) => f.entry.name === "solo");
    expect(solo?.entry.baseDir).toBe(projectRoot);
  });

  it("treats a root containing SKILL.md as one skill and does not recurse into it", () => {
    const base = tempDir();
    const root = path.join(base, "one-skill");
    writeSkill(root, "root-skill");
    writeSkill(path.join(root, "sub"), "sub-skill");
    const found = discoverSkillEntries({
      cwd: base,
      roots: { project: [], global: [root] },
    });
    expect(found.map((f) => f.entry.name)).toEqual(["root-skill"]);
    expect(found[0]?.scope).toBe("global");
  });

  it("does not follow symlink loops and is deterministic", () => {
    const base = tempDir();
    const root = path.join(base, "skills");
    writeSkill(path.join(root, "bee"), "bee");
    writeSkill(path.join(root, "aye"), "aye");
    symlinkSync(root, path.join(root, "loop"), "dir");
    const found = discoverSkillEntries({
      cwd: base,
      roots: { project: [root], global: [] },
    });
    expect(found.map((f) => f.entry.name)).toEqual(["aye", "bee"]);
  });
});

describe("updateSkillRegistries (S1, S2, S3, S5, S7, S8, S11)", () => {
  it("creates the global registry keyed by path; loaded wins availability, disk-only is recorded unavailable (S2, S5)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const diskRoot = path.join(home, "disk-skills");
    const diskDir = path.join(diskRoot, "diskonly");
    writeSkill(diskDir, "diskonly");
    writeManifest(diskDir, { prompt: ["disk phrase"], bash: ["git push"] });

    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [diskRoot] },
      loadedSkills: [
        loadedSkill({ disableModelInvocation: true }),
        // baseDir missing: defaults to dirname(filePath); manifests map by name.
        { name: "no-base", filePath: "/ext/no-base/SKILL.md" },
        { name: "", filePath: "/ext/empty/SKILL.md", baseDir: "/ext/empty" },
        "garbage",
      ],
      manifests: {
        "loaded-one": manifestWith({
          prompt: ["pr", "pr"],
          readFirst: ["comments_audit", "comments_audit"],
          bash: [
            { when: "before", match: ["git push"] },
            { when: "after", match: ["gh pr create"] },
          ],
        }),
      },
    });

    const globalDoc = result.global;
    expect(globalDoc).not.toBeNull();
    expect(result.project).toEqual({});
    expect(existsSync(projectFile)).toBe(false);
    expect(globalDoc?.["/ext/loaded-one/SKILL.md"]).toEqual({
      name: "loaded-one",
      enabled: true,
      available: true,
      path: "/ext/loaded-one/SKILL.md",
      hooks: {
        enabled: true,
        prompt: ["pr"],
        pretool: { bash: ["git push"] },
        posttool: { bash: ["gh pr create"] },
        readFirst: ["comments_audit"],
      },
    });
    expect(globalDoc?.["/ext/no-base/SKILL.md"]).toMatchObject({
      name: "no-base",
      enabled: true,
      available: true,
      hooks: { enabled: true, prompt: [], pretool: {}, posttool: {}, readFirst: [] },
    });
    // The registry round-trip keeps the gate for host-loaded skills.
    expect(manifestsOfRegistry([globalDoc ?? {}])["loaded-one"]?.readFirst).toEqual([
      "comments_audit",
    ]);
    const diskPath = path.join(diskDir, "SKILL.md");
    expect(globalDoc?.[diskPath]).toEqual({
      name: "diskonly",
      enabled: true,
      available: false,
      path: diskPath,
      hooks: {
        enabled: true,
        prompt: ["disk phrase"],
        pretool: {},
        posttool: { bash: ["git push"] },
        readFirst: [],
      },
    });
    // Formatted on disk exactly as formatRegistry renders the returned document.
    expect(readFileSync(globalFile, "utf8")).toBe(formatRegistry(globalDoc as never));
  });

  it("records both colliding same-name skills: winner available true, loser false, both enabled (S7)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const extRoot = path.join(home, "ext");
    const winnerDir = path.join(extRoot, "winner");
    const loserDir = path.join(extRoot, "loser");
    writeSkill(winnerDir, "dup");
    writeSkill(loserDir, "dup");
    const winnerPath = path.join(winnerDir, "SKILL.md");
    const loserPath = path.join(loserDir, "SKILL.md");

    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [extRoot] },
      loadedSkills: [{ name: "dup", filePath: winnerPath }],
    });
    expect(result.global?.[winnerPath]).toMatchObject({
      name: "dup",
      enabled: true,
      available: true,
    });
    expect(result.global?.[loserPath]).toMatchObject({
      name: "dup",
      enabled: true,
      available: false,
    });
  });

  it("keeps deleted skills with available false and never deletes entries (S3)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const deletedPath = "/gone/deleted/SKILL.md";
    mkdirSync(path.dirname(globalFile), { recursive: true });
    writeFileSync(
      globalFile,
      formatRegistry({
        [deletedPath]: {
          name: "deleted",
          enabled: true,
          available: true,
          path: deletedPath,
          hooks: { enabled: true, prompt: ["hi"], pretool: {}, posttool: {}, readFirst: [] },
          note: "keep me",
        },
      }),
    );
    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [],
    });
    expect(result.global?.[deletedPath]).toEqual({
      name: "deleted",
      enabled: true,
      available: false,
      path: deletedPath,
      hooks: { enabled: true, prompt: ["hi"], pretool: {}, posttool: {}, readFirst: [] },
      note: "keep me",
    });
  });

  it("records project skills in the project file only, and creates no project file without project entries (S8)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const projectSkillPath = path.join(cwd, ".pi", "skills", "projone", "SKILL.md");
    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [{ name: "projone", filePath: projectSkillPath }, loadedSkill()],
      manifests: {},
    });
    expect(result.project?.[projectSkillPath]).toMatchObject({
      name: "projone",
      enabled: true,
      available: true,
      path: projectSkillPath,
    });
    expect(result.global?.[projectSkillPath]).toBeUndefined();
    expect(result.global?.["/ext/loaded-one/SKILL.md"]).toMatchObject({ available: true });
    expect(readFileSync(projectFile, "utf8")).toBe(formatRegistry(result.project as never));

    // Without project entries and without an existing project file: nothing is created.
    const second = updateFixture();
    const result2 = updateSkillRegistries({
      cwd: second.cwd,
      home: second.home,
      globalFile: second.globalFile,
      projectFile: second.projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [loadedSkill()],
      manifests: {},
    });
    expect(result2.project).toEqual({});
    expect(existsSync(second.projectFile)).toBe(false);
  });

  it("merges hooks additively preserving user values, unknown keys, disabled flags; malformed preserved (S11)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const skillPath = "/ext/loaded-one/SKILL.md";
    mkdirSync(path.dirname(globalFile), { recursive: true });
    writeFileSync(
      globalFile,
      formatRegistry({
        [skillPath]: {
          name: "old-name",
          enabled: false,
          available: false,
          path: "/old/loaded-one/SKILL.md",
          extra: "keep",
          hooks: {
            enabled: false,
            prompt: ["manual phrase"],
            readFirst: ["existing_tool"],
            pretool: { bash: ["user cmd"], weird: ["keep me"] },
            posttool: "junk-phase",
            customHook: 123,
          },
        },
        "/hand/SKILL.md": "hand-written",
        "/malformed/SKILL.md": { enabled: false },
      }),
    );

    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [loadedSkill()],
      manifests: {
        "loaded-one": manifestWith({
          prompt: ["manual phrase", "fresh phrase"],
          readFirst: ["comments_audit", "existing_tool"],
          bash: [
            { when: "before", match: ["git push", "user cmd"] },
            { when: "after", match: ["npm test"] },
          ],
          read: [{ when: "before", match: ["**/*.md"] }],
        }),
      },
    });

    expect(Object.keys(result.global ?? {})).toEqual([
      skillPath,
      "/hand/SKILL.md",
      "/malformed/SKILL.md",
    ]);
    expect(result.global?.[skillPath]).toEqual({
      name: "loaded-one",
      enabled: false,
      available: true,
      path: skillPath,
      extra: "keep",
      hooks: {
        enabled: false,
        prompt: ["manual phrase", "fresh phrase"],
        readFirst: ["existing_tool", "comments_audit"],
        pretool: { bash: ["user cmd", "git push"], weird: ["keep me"], read: ["**/*.md"] },
        posttool: "junk-phase",
        customHook: 123,
      },
    });
    expect(result.global?.["/hand/SKILL.md"]).toBe("hand-written");
    expect(result.global?.["/malformed/SKILL.md"]).toEqual({ enabled: false });

    // Re-running adds no duplicates.
    const again = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [loadedSkill()],
      manifests: {
        "loaded-one": manifestWith({
          prompt: ["manual phrase", "fresh phrase"],
          readFirst: ["comments_audit", "existing_tool"],
          bash: [{ when: "before", match: ["git push", "user cmd"] }],
        }),
      },
    });
    const globalDoc = again.global;
    if (globalDoc === null) throw new Error("expected a global registry");
    const hooks = (
      globalDoc[skillPath] as {
        hooks: { prompt: string[]; pretool: { bash: string[] }; readFirst: string[] };
      }
    ).hooks;
    expect(hooks.prompt).toEqual(["manual phrase", "fresh phrase"]);
    expect(hooks.pretool.bash).toEqual(["user cmd", "git push"]);
    expect(hooks.readFirst).toEqual(["existing_tool", "comments_audit"]);
  });

  it("leaves an invalid registry file byte-untouched and returns null for that scope (S11)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    mkdirSync(path.dirname(globalFile), { recursive: true });
    writeFileSync(globalFile, "{not json");
    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [loadedSkill()],
      manifests: {},
    });
    expect(result.global).toBeNull();
    expect(readFileSync(globalFile, "utf8")).toBe("{not json");
    expect(result.project).toEqual({});
  });

  it("seeds a missing global registry from the legacy catalog once, never touching the legacy file (S1, S11)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const legacyFile = path.join(home, ".agents", "hooks.json");
    const legacyPath = "/legacy/old-skill/SKILL.md";
    mkdirSync(path.dirname(legacyFile), { recursive: true });
    const legacyText = JSON.stringify({
      "old-skill": {
        enabled: false,
        path: legacyPath,
        prompt: ["legacy phrase"],
        pretool: { bash: ["legacy cmd"] },
        posttool: { edit: ["src/**"] },
      },
      bad: { path: "" },
      nope: "hand-written",
    });
    writeFileSync(legacyFile, legacyText);

    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile,
      roots: { project: [], global: [] },
      loadedSkills: [],
      manifests: {},
    });
    expect(result.global?.[legacyPath]).toEqual({
      name: "old-skill",
      enabled: true,
      available: false,
      path: legacyPath,
      hooks: {
        enabled: false,
        prompt: ["legacy phrase"],
        pretool: { bash: ["legacy cmd"] },
        posttool: { edit: ["src/**"] },
        readFirst: [],
      },
    });
    expect(Object.keys(result.global ?? {})).toEqual([legacyPath]);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyText);

    // A later host load flips available and merges additively; hooks.enabled stays false.
    const again = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile,
      roots: { project: [], global: [] },
      loadedSkills: [{ name: "old-skill", filePath: legacyPath, baseDir: "/legacy/old-skill" }],
      manifests: {
        "old-skill": manifestWith({
          prompt: ["fresh phrase"],
          bash: [{ when: "before", match: ["new cmd"] }],
        }),
      },
    });
    expect(again.global?.[legacyPath]).toMatchObject({
      enabled: true,
      available: true,
      hooks: { enabled: false, prompt: ["legacy phrase", "fresh phrase"] },
    });
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyText);
  });

  it("legacyFile: null disables migration even when a legacy file exists (S1)", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const legacyFile = path.join(home, ".agents", "hooks.json");
    mkdirSync(path.dirname(legacyFile), { recursive: true });
    writeFileSync(
      legacyFile,
      JSON.stringify({ ghost: { enabled: true, path: "/g/SKILL.md", prompt: [] } }),
    );
    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [],
      manifests: {},
    });
    expect(result.global).toEqual({});
  });
});

describe("updateSkillRegistries short-circuit (S12)", () => {
  it("skips the update while the host signature and both registry mtimes are unchanged, and re-runs after an mtime bump", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const diskRoot = path.join(home, "disk-skills");
    writeSkill(path.join(diskRoot, "first"), "first");
    const input = {
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [diskRoot] },
      loadedSkills: [loadedSkill()],
      manifests: {},
    };
    const first = updateSkillRegistries(input);
    const firstPath = path.join(diskRoot, "first", "SKILL.md");
    expect(first.global?.[firstPath]).toMatchObject({ name: "first" });

    // A new disk skill appears, but neither the host signature nor the registry
    // mtimes changed: the update short-circuits and returns the previous result.
    writeSkill(path.join(diskRoot, "second"), "second");
    const secondPath = path.join(diskRoot, "second", "SKILL.md");
    const second = updateSkillRegistries(input);
    expect(second.global?.[secondPath]).toBeUndefined();
    expect(second.global).toEqual(first.global);
    expect(second.project).toEqual(first.project);

    // Bumping a registry mtime (as an external edit would) forces a real update.
    const bumped = new Date(Date.now() + 60_000);
    utimesSync(globalFile, bumped, bumped);
    const third = updateSkillRegistries(input);
    expect(third.global?.[secondPath]).toMatchObject({ name: "second" });
  });

  it("retries persistence after a failed write instead of serving the failed result from cache", () => {
    const { cwd, home, projectFile } = updateFixture();
    const blockedDir = path.join(home, "blocked");
    mkdirSync(blockedDir, { recursive: true });
    // Occupy the registry file's parent path with a regular file so the write fails.
    const blocker = path.join(blockedDir, "skills");
    writeFileSync(blocker, "not a directory");
    const globalFile = path.join(blocker, "skills.json");
    const input = {
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [loadedSkill()],
      manifests: {},
    };

    const first = updateSkillRegistries(input);
    expect(first.global?.["/ext/loaded-one/SKILL.md"]).toMatchObject({ name: "loaded-one" });
    expect(existsSync(globalFile)).toBe(false);

    rmSync(blocker);
    mkdirSync(blocker, { recursive: true });
    const second = updateSkillRegistries(input);
    expect(second.global?.["/ext/loaded-one/SKILL.md"]).toMatchObject({ name: "loaded-one" });
    expect(readRegistryText(globalFile)).toContain("loaded-one");
  });

  it("re-runs when the host-loaded signature changes even with unchanged mtimes", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const base = {
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      manifests: {},
    };
    updateSkillRegistries({ ...base, loadedSkills: [loadedSkill()] });
    const other = loadedSkill({
      name: "other-one",
      filePath: "/ext/other/SKILL.md",
      baseDir: "/ext/other",
    });
    const result = updateSkillRegistries({ ...base, loadedSkills: [loadedSkill(), other] });
    expect(result.global?.["/ext/other/SKILL.md"]).toMatchObject({ name: "other-one" });
  });
});

describe("setSkillFlag (S6)", () => {
  function seedRegistry(): { file: string; skillPath: string } {
    const dir = tempDir();
    const file = path.join(dir, "skills.json");
    const skillPath = "/ext/loaded-one/SKILL.md";
    writeFileSync(
      file,
      formatRegistry({
        [skillPath]: {
          name: "loaded-one",
          enabled: true,
          available: true,
          path: skillPath,
          unknown: "keep",
          hooks: {
            enabled: true,
            prompt: ["pr"],
            pretool: { bash: ["git push"] },
            posttool: {},
          },
        },
      }),
    );
    return { file, skillPath };
  }

  it("toggles enabled and hooks.enabled without touching available, rules, or unknown keys", () => {
    const { file, skillPath } = seedRegistry();
    expect(setSkillFlag(file, skillPath, "enabled", false)).toBe(true);
    let doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    expect(doc[skillPath]).toMatchObject({
      enabled: false,
      available: true,
      unknown: "keep",
      hooks: { enabled: true, prompt: ["pr"], pretool: { bash: ["git push"] } },
    });

    expect(setSkillFlag(file, skillPath, "hooksEnabled", false)).toBe(true);
    doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    expect(doc[skillPath]).toMatchObject({
      enabled: false,
      available: true,
      hooks: { enabled: false, prompt: ["pr"] },
    });
  });

  it("refuses to mutate available and refuses missing entries/files without writing", () => {
    const { file, skillPath } = seedRegistry();
    const before = readFileSync(file, "utf8");
    expect(setSkillFlag(file, skillPath, "available" as never, false)).toBe(false);
    expect(setSkillFlag(file, "/missing/SKILL.md", "enabled", false)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);

    const dir = tempDir();
    const missing = path.join(dir, "missing.json");
    expect(setSkillFlag(missing, skillPath, "enabled", false)).toBe(false);
    expect(existsSync(missing)).toBe(false);

    const invalid = path.join(dir, "invalid.json");
    writeFileSync(invalid, "{bad");
    expect(setSkillFlag(invalid, skillPath, "enabled", false)).toBe(false);
    expect(readFileSync(invalid, "utf8")).toBe("{bad");
  });
});

describe("project enabled override (S5)", () => {
  it("preserves a minimal project override for a global skill untouched through updates", () => {
    const { cwd, home, globalFile, projectFile } = updateFixture();
    const skillPath = "/ext/loaded-one/SKILL.md";
    const override = { name: "loaded-one", path: skillPath, enabled: false };
    mkdirSync(path.dirname(projectFile), { recursive: true });
    writeFileSync(projectFile, formatRegistry({ [skillPath]: override }));
    const result = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [loadedSkill()],
      manifests: {},
    });
    expect(result.project?.[skillPath]).toEqual(override);
    expect(Object.keys(result.project?.[skillPath] as object).sort()).toEqual([
      "enabled",
      "name",
      "path",
    ]);
    expect(result.global?.[skillPath]).toMatchObject({ enabled: true, available: true });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ [skillPath]: override });

    // Even with no loaded skills the override is not flipped to available:false.
    const again = updateSkillRegistries({
      cwd,
      home,
      globalFile,
      projectFile,
      legacyFile: null,
      roots: { project: [], global: [] },
      loadedSkills: [],
      manifests: {},
    });
    expect(again.project?.[skillPath]).toEqual(override);
  });

  it("setProjectEnabledOverride creates a minimal entry in a missing file and never touches the global file", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "proj", "skills.json");
    const globalFile = path.join(dir, "global.json");
    writeFileSync(globalFile, '{"untouched":true}\n');
    const skillPath = "/ext/loaded-one/SKILL.md";
    expect(setProjectEnabledOverride(projectFile, skillPath, "loaded-one", false)).toBe(true);
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({
      [skillPath]: { name: "loaded-one", path: skillPath, enabled: false },
    });
    expect(readFileSync(globalFile, "utf8")).toBe('{"untouched":true}\n');
    // Formatting is the registry format.
    expect(readFileSync(projectFile, "utf8")).toBe(
      formatRegistry(JSON.parse(readFileSync(projectFile, "utf8"))),
    );
  });

  it("setProjectEnabledOverride updates an existing override preserving keys, without adding available/hooks", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "skills.json");
    const skillPath = "/ext/loaded-one/SKILL.md";
    writeFileSync(
      projectFile,
      formatRegistry({
        [skillPath]: { name: "loaded-one", path: skillPath, enabled: false, note: "keep" },
        "/other/SKILL.md": { name: "other", path: "/other/SKILL.md", enabled: true },
      }),
    );
    expect(setProjectEnabledOverride(projectFile, skillPath, "loaded-one", true)).toBe(true);
    const doc = JSON.parse(readFileSync(projectFile, "utf8"));
    expect(doc[skillPath]).toEqual({
      name: "loaded-one",
      path: skillPath,
      enabled: true,
      note: "keep",
    });
    expect(doc["/other/SKILL.md"]).toEqual({
      name: "other",
      path: "/other/SKILL.md",
      enabled: true,
    });
  });

  it("setProjectEnabledOverride with null removes a minimal override but resets a full entry to enabled:true", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "skills.json");
    const globalPath = "/ext/global-one/SKILL.md";
    const projectPath = "/proj/proj-one/SKILL.md";
    writeFileSync(
      projectFile,
      formatRegistry({
        [globalPath]: { name: "global-one", path: globalPath, enabled: false },
        [projectPath]: {
          name: "proj-one",
          path: projectPath,
          enabled: false,
          available: true,
          hooks: { enabled: true, prompt: ["x"], pretool: {}, posttool: {} },
        },
      }),
    );
    expect(setProjectEnabledOverride(projectFile, globalPath, "global-one", null)).toBe(true);
    let doc = JSON.parse(readFileSync(projectFile, "utf8"));
    expect(doc[globalPath]).toBeUndefined();
    expect(doc[projectPath]?.enabled).toBe(false);
    expect(setProjectEnabledOverride(projectFile, projectPath, "proj-one", null)).toBe(true);
    doc = JSON.parse(readFileSync(projectFile, "utf8"));
    expect(doc[projectPath]).toMatchObject({ enabled: true, available: true });
    expect(doc[projectPath]?.hooks).toEqual({
      enabled: true,
      prompt: ["x"],
      pretool: {},
      posttool: {},
    });
    // Removing an absent override is a refusal without writes.
    const before = readFileSync(projectFile, "utf8");
    expect(setProjectEnabledOverride(projectFile, globalPath, "global-one", null)).toBe(false);
    expect(readFileSync(projectFile, "utf8")).toBe(before);
  });

  it("setProjectEnabledOverride leaves an invalid file byte-untouched and refuses nameless creation", () => {
    const dir = tempDir();
    const invalid = path.join(dir, "invalid.json");
    writeFileSync(invalid, "{bad");
    expect(setProjectEnabledOverride(invalid, "/ext/a/SKILL.md", "a", false)).toBe(false);
    expect(readFileSync(invalid, "utf8")).toBe("{bad");
    const missing = path.join(dir, "missing.json");
    expect(setProjectEnabledOverride(missing, "/ext/a/SKILL.md", "", false)).toBe(false);
    expect(existsSync(missing)).toBe(false);
    expect(setProjectEnabledOverride(missing, "/ext/a/SKILL.md", "a", null)).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  it("setProjectHooksOverride creates a minimal hooks-only entry in a missing file, never available/enabled", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "proj", "skills.json");
    const skillPath = "/ext/loaded-one/SKILL.md";
    expect(setProjectHooksOverride(projectFile, skillPath, "loaded-one", false)).toBe(true);
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({
      [skillPath]: { name: "loaded-one", path: skillPath, hooks: { enabled: false } },
    });
  });

  it("setProjectHooksOverride preserves existing keys and an enabled override, and never adds available", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "skills.json");
    const skillPath = "/ext/loaded-one/SKILL.md";
    writeFileSync(
      projectFile,
      formatRegistry({
        [skillPath]: { name: "loaded-one", path: skillPath, enabled: false, note: "keep" },
      }),
    );
    expect(setProjectHooksOverride(projectFile, skillPath, "loaded-one", false)).toBe(true);
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({
      [skillPath]: {
        name: "loaded-one",
        path: skillPath,
        enabled: false,
        note: "keep",
        hooks: { enabled: false },
      },
    });
    // Coexistence the other way: removing the enabled override keeps the hooks override.
    expect(setProjectEnabledOverride(projectFile, skillPath, "loaded-one", null)).toBe(true);
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({
      [skillPath]: {
        name: "loaded-one",
        path: skillPath,
        note: "keep",
        hooks: { enabled: false },
      },
    });
  });

  it("setProjectHooksOverride on a full project entry preserves its rules and only flips hooks.enabled", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "skills.json");
    const skillPath = "/proj/proj-one/SKILL.md";
    writeFileSync(
      projectFile,
      formatRegistry({
        [skillPath]: {
          name: "proj-one",
          path: skillPath,
          enabled: true,
          available: true,
          customNote: "keep",
          hooks: { enabled: true, prompt: ["x"], pretool: { bash: ["run"] }, posttool: {} },
        },
      }),
    );
    expect(setProjectHooksOverride(projectFile, skillPath, "proj-one", false)).toBe(true);
    expect(JSON.parse(readFileSync(projectFile, "utf8"))[skillPath]).toEqual({
      name: "proj-one",
      path: skillPath,
      enabled: true,
      available: true,
      customNote: "keep",
      hooks: { enabled: false, prompt: ["x"], pretool: { bash: ["run"] }, posttool: {} },
    });
  });

  it("setProjectHooksOverride with null deletes a hooks-only minimal, spares an enabled override, resets a full entry", () => {
    const dir = tempDir();
    const projectFile = path.join(dir, "skills.json");
    const hooksOnly = "/ext/hooks-only/SKILL.md";
    const both = "/ext/both/SKILL.md";
    const full = "/proj/full/SKILL.md";
    writeFileSync(
      projectFile,
      formatRegistry({
        [hooksOnly]: { name: "hooks-only", path: hooksOnly, hooks: { enabled: false } },
        [both]: {
          name: "both",
          path: both,
          enabled: false,
          hooks: { enabled: false },
        },
        [full]: {
          name: "full",
          path: full,
          enabled: true,
          available: true,
          hooks: { enabled: false, prompt: ["x"], pretool: {}, posttool: {} },
        },
      }),
    );
    expect(setProjectHooksOverride(projectFile, hooksOnly, "hooks-only", null)).toBe(true);
    let doc = JSON.parse(readFileSync(projectFile, "utf8"));
    expect(doc[hooksOnly]).toBeUndefined();
    expect(setProjectHooksOverride(projectFile, both, "both", null)).toBe(true);
    doc = JSON.parse(readFileSync(projectFile, "utf8"));
    expect(doc[both]).toEqual({ name: "both", path: both, enabled: false });
    expect(setProjectHooksOverride(projectFile, full, "full", null)).toBe(true);
    doc = JSON.parse(readFileSync(projectFile, "utf8"));
    expect(doc[full]?.hooks).toEqual({
      enabled: true,
      prompt: ["x"],
      pretool: {},
      posttool: {},
    });
    expect(doc[full]?.available).toBe(true);
    // Removing an absent hooks override is a refusal without writes.
    const before = readFileSync(projectFile, "utf8");
    expect(setProjectHooksOverride(projectFile, hooksOnly, "hooks-only", null)).toBe(false);
    expect(readFileSync(projectFile, "utf8")).toBe(before);
  });

  it("setProjectHooksOverride leaves an invalid file byte-untouched and refuses nameless creation", () => {
    const dir = tempDir();
    const invalid = path.join(dir, "invalid.json");
    writeFileSync(invalid, "{bad");
    expect(setProjectHooksOverride(invalid, "/ext/a/SKILL.md", "a", false)).toBe(false);
    expect(readFileSync(invalid, "utf8")).toBe("{bad");
    const missing = path.join(dir, "missing.json");
    expect(setProjectHooksOverride(missing, "/ext/a/SKILL.md", "", false)).toBe(false);
    expect(existsSync(missing)).toBe(false);
    expect(setProjectHooksOverride(missing, "/ext/a/SKILL.md", "a", null)).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  globalRegistryFile,
  projectRegistryFile,
  updateSkillRegistries,
} from "../../lib/skills/skill-registry.ts";
import {
  loadScopedSkills,
  registerSkillsCommand,
  type SkillsCommandHandler,
} from "../../lib/skills/skills-command.ts";

const agentEnv = "PI_CODING_AGENT_DIR";
const fileEnv = "PI_WORKSPACES_SKILLS_FILE";
const dirs: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "skill-root-"));
  dirs.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv(agentEnv, undefined);
  vi.stubEnv(fileEnv, undefined);
  return { home, cwd: join(home, "project") };
}
function registry(root: string, config: string) {
  return join(root, config, "skills", "skills.json");
}
function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("chooses a dot-directory parent but preserves global override precedence", () => {
  const { home, cwd } = fixture();
  for (const agent of [undefined, "  ", join(home, "plain", "agent")]) {
    vi.stubEnv(agentEnv, agent);
    expect(globalRegistryFile()).toBe(registry(home, ".pi"));
    expect(projectRegistryFile(cwd)).toBe(registry(cwd, ".pi"));
  }
  const session = join(home, "sessions", ".gentle-shell");
  vi.stubEnv(agentEnv, ` ${join(session, "agent")} `);
  expect(globalRegistryFile()).toBe(join(session, "skills", "skills.json"));
  const envFile = join(home, "env.json");
  const explicitFile = join(home, "explicit.json");
  vi.stubEnv(fileEnv, ` ${envFile} `);
  expect(globalRegistryFile({ file: "  " })).toBe(envFile);
  expect(globalRegistryFile({ file: ` ${explicitFile} ` })).toBe(explicitFile);
  expect(projectRegistryFile(cwd)).toBe(registry(cwd, ".gentle-shell"));
});

it.each([".pi", ".gentle-shell"])(
  "refreshes and uses both %s registries in /skills",
  async (config) => {
    const { home, cwd } = fixture();
    if (config !== ".pi") vi.stubEnv(agentEnv, join(home, config, "agent"));
    const globalFile = registry(home, config);
    const projectFile = registry(cwd, config);
    const loadedSkills = [
      { name: "a-global", baseDir: join(home, "package", "a-global") },
      { name: "b-project", baseDir: join(cwd, ".agents", "skills", "b-project") },
    ].map((skill) => ({ ...skill, filePath: join(skill.baseDir, "SKILL.md") }));
    const decoys = config === ".pi" ? [] : [registry(home, ".pi"), registry(cwd, ".pi")];
    for (const file of decoys) write(file, "{}\n\n");
    const notifications: string[] = [];
    let handler: SkillsCommandHandler | undefined;
    registerSkillsCommand(
      {
        registerCommand: (name, cmd) => {
          expect(name).toBe("skills");
          handler = cmd.handler;
        },
      },
      {
        refresh: (dir) => {
          updateSkillRegistries({ cwd: dir, loadedSkills, legacyFile: null });
        },
      },
    );
    if (handler === undefined) throw new Error("missing /skills handler");
    let mounted = false;
    await handler("", {
      cwd,
      ui: {
        notify: (message) => {
          notifications.push(message);
        },
        custom: async (factory) => {
          mounted = true;
          const panel = factory({ terminal: { rows: 40 } }, {}, {}, () => {});
          expect(panel.render(160).join("\n")).toContain("a-global");
          expect(panel.render(160).join("\n")).toContain("b-project");
          expect(loadScopedSkills(cwd).map(({ scope, file }) => [scope, file])).toEqual([
            ["global", globalFile],
            ["project", projectFile],
          ]);
          panel.handleInput("\r");
          panel.handleInput("p");
          expect(
            loadScopedSkills(cwd).find(({ scope }) => scope === "global")?.effectiveEnabled,
          ).toBe(false);
          panel.handleInput("\u001b");
          panel.handleInput("\u001b[B");
          panel.handleInput("\r");
          const before = [globalFile, projectFile].map((file) => readFileSync(file));
          panel.handleInput("g");
          expect(panel.render(160).join("\n")).toContain("unchanged");
          expect([globalFile, projectFile].map((file) => readFileSync(file))).toEqual(before);
          panel.handleInput("\u001b");
          panel.handleInput("\u001b");
        },
      },
    });
    expect(mounted).toBe(true);
    expect(notifications).toEqual([]);
    for (const file of decoys) expect(readFileSync(file, "utf8")).toBe("{}\n\n");
  },
);

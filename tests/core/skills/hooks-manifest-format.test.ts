import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { updateSkillRegistries } from "../../../lib/skills/skill-registry.ts";
import {
  manifestFileIn,
  parseManifestObject,
  parseTriggersManifest,
} from "../../../lib/skills/skill-triggers.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "hooks-manifest-"));
  roots.push(root);
  return root;
}

function writeSkillDir(
  root: string,
  name: string,
  manifestText: string,
): {
  dir: string;
  file: string;
} {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "hooks"), { recursive: true });
  const file = path.join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\n---\n# Body\n`);
  writeFileSync(manifestFileIn(dir), manifestText);
  return { dir, file };
}

function registryHooksFor(skill: { dir: string; file: string }, name: string): unknown {
  const root = tempRoot();
  const cwd = path.join(root, "cwd");
  mkdirSync(cwd, { recursive: true });
  const updated = updateSkillRegistries({
    cwd,
    home: path.join(root, "home"),
    globalFile: path.join(root, "global.json"),
    projectFile: path.join(root, "project.json"),
    legacyFile: null,
    loadedSkills: [{ name, filePath: skill.file, baseDir: skill.dir }],
    roots: { project: [path.join(cwd, ".pi", "skills")], global: [] },
  });
  return (updated.global as Record<string, { hooks?: unknown }> | null | undefined)?.[skill.file]
    ?.hooks;
}

describe("canonical skill hooks manifest format", () => {
  const canonical = {
    enabled: true,
    prompt: ["ship a chain"],
    pretool: { bash: ["git push"], edit: ["src/**"] },
    posttool: { bash: ["npm test"] },
  };

  it("parses the complete hooks object into before/after trigger rules", () => {
    const parsed = parseTriggersManifest(JSON.stringify(canonical));
    expect(parsed).not.toBeNull();
    expect(parsed?.enabled).toBe(true);
    expect(parsed?.prompt).toEqual(["ship a chain"]);
    expect(parsed?.bash).toEqual([
      { when: "before", match: ["git push"] },
      { when: "after", match: ["npm test"] },
    ]);
    expect(parsed?.edit).toEqual([{ when: "before", match: ["src/**"] }]);
  });

  it("registers hooks identical to the complete canonical skill hooks file", () => {
    const root = tempRoot();
    const skill = writeSkillDir(root, "demo", JSON.stringify(canonical));
    expect(registryHooksFor(skill, "demo")).toEqual({
      enabled: true,
      prompt: ["ship a chain"],
      pretool: { bash: ["git push"], edit: ["src/**"] },
      posttool: { bash: ["npm test"] },
      readFirst: [],
    });
  });

  it("honours a skill manifest that disables its hooks by default", () => {
    const root = tempRoot();
    const manifest = { enabled: false, prompt: [], pretool: { bash: ["git push"] }, posttool: {} };
    const skill = writeSkillDir(root, "off", JSON.stringify(manifest));
    expect(registryHooksFor(skill, "off")).toEqual({ ...manifest, readFirst: [] });
  });

  it("keeps the legacy flat tool-rule manifest readable", () => {
    const legacy = {
      prompt: ["old phrase"],
      bash: [
        { when: "before", match: ["git push"] },
        { when: "after", match: ["gh pr create"] },
      ],
    };
    const parsed = parseTriggersManifest(JSON.stringify(legacy));
    expect(parsed).not.toBeNull();
    expect(parsed?.bash).toEqual(legacy.bash);
    expect(parsed?.prompt).toEqual(["old phrase"]);
    const root = tempRoot();
    const skill = writeSkillDir(root, "legacy", JSON.stringify(legacy));
    expect(registryHooksFor(skill, "legacy")).toEqual({
      enabled: true,
      prompt: ["old phrase"],
      pretool: { bash: ["git push"] },
      posttool: { bash: ["gh pr create"] },
      readFirst: [],
    });
  });

  it("rejects malformed canonical documents without partial rules", () => {
    expect(parseManifestObject({ pretool: { bash: "git push" } })).toBeNull();
    expect(parseManifestObject({ pretool: { unknown: ["x"] } })).toBeNull();
    expect(parseManifestObject({ posttool: [] })).toBeNull();
    expect(parseManifestObject({ enabled: "yes", prompt: [] })).toBeNull();
    expect(parseManifestObject({ prompt: "not a list" })).toBeNull();
    expect(parseManifestObject({ pretool: { bash: ["a"] }, bash: [] })).toBeNull();
  });
});

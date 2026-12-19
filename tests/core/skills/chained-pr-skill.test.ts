import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CHAINED_PR_SKILL_NAME,
  SUPERSEDED_CHAINED_PR_SKILL_NAME,
} from "../../../lib/skills/hidden-skills.ts";
import { updateSkillRegistries } from "../../../lib/skills/skill-registry.ts";
import { manifestFileIn, parseTriggersManifest } from "../../../lib/skills/skill-triggers.ts";

const SKILL_DIR = fileURLToPath(new URL("../../../skills/chained-pr", import.meta.url));
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");

const PRETOOL_BASH = [
  "gh pr create",
  "gh pr edit",
  "gh pr ready",
  "gh pr merge",
  "gh stack init",
  "gh stack submit",
  "gh stack rebase",
  "gh stack merge",
  "gh stack unstack",
];

const CANONICAL_HOOKS = {
  enabled: true,
  prompt: [],
  pretool: { bash: PRETOOL_BASH },
  posttool: {},
};

const SECTION_ORDER = [
  "## Activation Contract",
  "## Hard Rules",
  "## Decision Gates",
  "## Execution Steps",
  "## Output Contract",
  "## References",
];

describe("chained-pr skill package", () => {
  it("declares the skill name the compatibility filter hides gentle-ai-chained-pr for", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(frontMatter).toContain(`name: ${CHAINED_PR_SKILL_NAME}`);
    expect(frontMatter).toContain("license: Apache-2.0");
    expect(SUPERSEDED_CHAINED_PR_SKILL_NAME).toBe("gentle-ai-chained-pr");
  });

  it("follows the skill style-guide section order", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    let last = -1;
    for (const heading of SECTION_ORDER) {
      const index = text.indexOf(`\n${heading}\n`);
      expect(index, heading).toBeGreaterThan(last);
      last = index;
    }
  });

  it("ships the complete canonical hooks object identical to the registry shape", () => {
    const rawText = readFileSync(manifestFileIn(SKILL_DIR), "utf8");
    const raw = JSON.parse(rawText) as unknown;
    expect(raw).toEqual(CANONICAL_HOOKS);
    const parsed = parseTriggersManifest(rawText);
    expect(parsed).not.toBeNull();
    expect(parsed?.enabled).toBe(true);
    expect(parsed?.prompt).toEqual([]);
    expect(parsed?.bash).toEqual([{ when: "before", match: PRETOOL_BASH }]);
    expect(parsed?.read).toEqual([]);
    expect(parsed?.write).toEqual([]);
    expect(parsed?.edit).toEqual([]);
  });

  it("copies the complete skill hooks object into the registry hooks entry", () => {
    const root = mkdtempSync(path.join(tmpdir(), "chained-pr-skill-"));
    try {
      const cwd = path.join(root, "cwd");
      const home = path.join(root, "home");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(home, { recursive: true });
      const updated = updateSkillRegistries({
        cwd,
        home,
        globalFile: path.join(root, "global.json"),
        projectFile: path.join(root, "project.json"),
        legacyFile: null,
        loadedSkills: [{ name: "chained-pr", filePath: SKILL_FILE, baseDir: SKILL_DIR }],
        roots: { project: [path.join(cwd, ".pi", "skills")], global: [] },
      });
      const entry = (updated.global as Record<string, { hooks?: unknown }> | null | undefined)?.[
        SKILL_FILE
      ];
      expect(entry?.hooks).toEqual(CANONICAL_HOOKS);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tells the agent to call chained_pr from codemode and links an existing reference", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain("tools.chained_pr");
    expect(text).toContain("codemode");
    expect(text).toContain("references/merge-and-fix.md");
    expect(existsSync(path.join(SKILL_DIR, "references", "merge-and-fix.md"))).toBe(true);
  });

  it("keeps SKILL.md within the style-guide budget", () => {
    const bytes = Buffer.byteLength(readFileSync(SKILL_FILE), "utf8");
    expect(bytes).toBeLessThanOrEqual(4000);
  });
});

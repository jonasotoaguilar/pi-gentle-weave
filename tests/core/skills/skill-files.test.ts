import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  skillFileOwner,
  skillFileScopes,
  skillReadGuardReason,
  stripSkillReadLimits,
} from "../../../lib/skills/skill-files.ts";

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "pi-ws-skill-files-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let skillsDir = "";

beforeEach(() => {
  rmSync(join(root, "skills"), { recursive: true, force: true });
  skillsDir = join(root, "skills");
  mkdirSync(join(skillsDir, "pr-strategy", "references"), { recursive: true });
  writeFileSync(join(skillsDir, "pr-strategy", "SKILL.md"), "# chained-pr\n");
  writeFileSync(join(skillsDir, "pr-strategy", "references", "details.md"), "# details\n");
  mkdirSync(join(skillsDir, "pr-strategy", "assets"), { recursive: true });
  writeFileSync(join(skillsDir, "pr-strategy", "assets", "config.json"), "{}\n");
  mkdirSync(join(skillsDir, "pr-strategy", "scripts"), { recursive: true });
  writeFileSync(join(skillsDir, "pr-strategy", "scripts", "docs-check.mjs"), "// script\n");
  mkdirSync(join(skillsDir, "chained-pr-extra"), { recursive: true });
  writeFileSync(join(skillsDir, "chained-pr-extra", "SKILL.md"), "# other\n");
  writeFileSync(join(skillsDir, "standalone.md"), "# standalone\n");
  writeFileSync(join(skillsDir, "another.md"), "# another\n");
});

const folderSkill = () => ({
  name: "pr-strategy",
  filePath: join(skillsDir, "pr-strategy", "SKILL.md"),
  baseDir: join(skillsDir, "pr-strategy"),
});

describe("skill file scopes: a skill owns its markdown documents inside its folder (S2, S4)", () => {
  it("owns the SKILL.md and markdown references inside its folder, never scripts, assets or the folder itself", () => {
    const scopes = skillFileScopes([folderSkill()]);
    const owner = (path: string) => skillFileOwner(path, skillsDir, scopes)?.name ?? null;
    expect(owner(join(skillsDir, "pr-strategy", "SKILL.md"))).toBe("pr-strategy");
    expect(owner(join(skillsDir, "pr-strategy", "references", "details.md"))).toBe("pr-strategy");
    expect(owner(join(skillsDir, "pr-strategy", "scripts", "docs-check.mjs"))).toBeNull();
    expect(owner(join(skillsDir, "pr-strategy", "assets", "config.json"))).toBeNull();
    expect(owner(join(skillsDir, "pr-strategy"))).toBeNull();
    expect(owner(join(skillsDir, "chained-pr-extra", "SKILL.md"))).toBeNull();
    expect(owner(join(skillsDir, "pr-strategy", "..", "another.md"))).toBeNull();
    expect(owner(join(root, "elsewhere.md"))).toBeNull();
  });

  it("resolves relative paths against the session cwd and symlinks before deciding", () => {
    const scopes = skillFileScopes([folderSkill()]);
    const relative = join("skills", "pr-strategy", "references", "details.md");
    expect(skillFileOwner(relative, root, scopes)?.name).toBe("pr-strategy");
    const real = realpathSync(root);
    expect(
      skillFileOwner(join(root, "skills", "pr-strategy", "SKILL.md"), root, scopes)?.path,
    ).toBe(join(real, "skills", "pr-strategy", "SKILL.md"));
  });

  it("a standalone .md skill owns only its own file, never its sibling files", () => {
    const scopes = skillFileScopes([
      { name: "standalone", filePath: join(skillsDir, "standalone.md"), baseDir: skillsDir },
    ]);
    expect(skillFileOwner(join(skillsDir, "standalone.md"), root, scopes)?.name).toBe("standalone");
    expect(skillFileOwner(join(skillsDir, "another.md"), root, scopes)).toBeNull();
    expect(skillFileOwner(skillsDir, root, scopes)).toBeNull();
  });

  it("ignores entries without a readable file path", () => {
    expect(skillFileScopes([{ name: "broken" }, { name: "null-path", filePath: null }])).toEqual(
      [],
    );
  });
});

describe("read limits on skill files: stripped so the whole file is read (S2)", () => {
  it("drops offset and limit from a read of the skill document or a reference inside it", () => {
    const scopes = skillFileScopes([folderSkill()]);
    const input: Record<string, unknown> = {
      path: join(skillsDir, "pr-strategy", "references", "details.md"),
      offset: 10,
      limit: 25,
    };
    const owner = stripSkillReadLimits(input, String(input.path), root, scopes);
    expect(owner?.name).toBe("pr-strategy");
    expect(input).toEqual({ path: join(skillsDir, "pr-strategy", "references", "details.md") });
    expect("offset" in input).toBe(false);
    expect("limit" in input).toBe(false);
  });

  it("leaves a read outside every skill untouched", () => {
    const scopes = skillFileScopes([folderSkill()]);
    const input: Record<string, unknown> = {
      path: join(skillsDir, "another.md"),
      offset: 5,
      limit: 10,
    };
    expect(stripSkillReadLimits(input, String(input.path), root, scopes)).toBeNull();
    expect(input).toEqual({ path: join(skillsDir, "another.md"), offset: 5, limit: 10 });
  });

  it("names the path and the read tool in the bash refusal message (S1)", () => {
    const scopes = skillFileScopes([folderSkill()]);
    const path = join(skillsDir, "pr-strategy", "references", "details.md");
    const owner = skillFileOwner(path, root, scopes);
    if (owner === null) throw new Error("expected an owner");
    expect(skillReadGuardReason(owner)).toBe(
      `Blocked: skills are read completely with the read tool, never through bash. Use read on ${owner.path}.`,
    );
  });
});

describe("read path forms the read tool resolves (S2)", () => {
  it("strips offset and limit for ~, @ prefix, file:// URL and unicode-space spellings", () => {
    const home = homedir();
    const homeDir = mkdtempSync(join(home, "pi-ws-skill-forms-"));
    try {
      const skillDir = join(homeDir, "my skill");
      mkdirSync(join(skillDir, "references"), { recursive: true });
      const skillFile = join(skillDir, "SKILL.md");
      writeFileSync(skillFile, "# skill\n");
      const scopes = skillFileScopes([{ name: "forms", filePath: skillFile }]);
      const tilde = `~/${relative(home, skillFile).split(sep).join("/")}`;
      const forms = [
        tilde,
        `@${skillFile}`,
        `file://${skillFile}`,
        `@${skillDir.replace("/my skill", "/my\u202Fskill")}/SKILL.md`,
      ];
      for (const candidate of forms) {
        const input: Record<string, unknown> = { path: candidate, offset: 2, limit: 1 };
        expect(stripSkillReadLimits(input, candidate, root, scopes), candidate).not.toBeNull();
        expect(input, candidate).toEqual({ path: candidate });
      }
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe("read tool filesystem variants for skill ownership (S2)", () => {
  it("resolves curly-quote, NFD and narrow-space spellings the read tool falls back to", () => {
    const check = (filePath: string, candidate: string) => {
      const scopes = skillFileScopes([{ name: "variant", filePath }]);
      const input: Record<string, unknown> = { path: candidate, offset: 1, limit: 1 };
      expect(stripSkillReadLimits(input, candidate, root, scopes)?.path).toBe(
        realpathSync(filePath),
      );
      expect(input).toEqual({ path: candidate });
    };
    const curlyFile = join(skillsDir, "gu\u00EDa\u2019s.md");
    writeFileSync(curlyFile, "# curly\n");
    check(curlyFile, join(skillsDir, "gu\u00EDa's.md"));
    const nfdFile = join(skillsDir, "gui\u0301a.md");
    writeFileSync(nfdFile, "# nfd\n");
    check(nfdFile, join(skillsDir, "gu\u00EDa.md"));
    const ampmFile = join(skillsDir, "shot 1.00\u202FPM.md");
    writeFileSync(ampmFile, "# shot\n");
    check(ampmFile, join(skillsDir, "shot 1.00 PM.md"));
    const dir = join(skillsDir, "capture d\u2019\u00E9cran");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "# folder\n");
    check(join(dir, "SKILL.md"), join(skillsDir, "capture d'\u00E9cran", "SKILL.md"));
  });

  it("keeps a literal non-skill file's limits when a variant skill file also exists (first existing wins)", () => {
    const curlySkill = join(skillsDir, "gu\u00EDa\u2019s.md");
    writeFileSync(curlySkill, "# skill\n");
    const literalPlain = join(skillsDir, "gu\u00EDa's.md");
    writeFileSync(literalPlain, "# plain\n");
    const scopes = skillFileScopes([{ name: "variant", filePath: curlySkill }]);
    const input: Record<string, unknown> = { path: literalPlain, offset: 1, limit: 1 };
    expect(stripSkillReadLimits(input, literalPlain, root, scopes)).toBeNull();
    expect(input).toEqual({ path: literalPlain, offset: 1, limit: 1 });
  });
});

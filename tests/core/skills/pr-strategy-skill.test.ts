import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  PR_STRATEGY_SKILL_NAME,
  SUPERSEDED_CHAINED_PR_SKILL_NAME,
} from "../../../lib/skills/hidden-skills.ts";
import { updateSkillRegistries } from "../../../lib/skills/skill-registry.ts";
import { manifestFileIn, parseTriggersManifest } from "../../../lib/skills/skill-triggers.ts";

const SKILL_DIR = fileURLToPath(new URL("../../../skills/pr-strategy", import.meta.url));
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");
const MERGE_FILE = path.join(SKILL_DIR, "references", "merge.md");
const FIX_FILE = path.join(SKILL_DIR, "references", "rebase-fix.md");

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
  readFirst: ["pr_publish"],
};

const SECTION_ORDER = [
  "## Activation Contract",
  "## Hard Rules",
  "## Decision Gates",
  "## Execution Steps",
  "## Output Contract",
  "## References",
];

function skillText(): string {
  return readFileSync(SKILL_FILE, "utf8");
}

function mergeText(): string {
  return readFileSync(MERGE_FILE, "utf8");
}

function fixText(): string {
  return readFileSync(FIX_FILE, "utf8");
}

describe("pr-strategy skill package", () => {
  it("declares the skill name the compatibility filter hides gentle-ai-chained-pr for", () => {
    const text = skillText();
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(frontMatter).toContain(`name: ${PR_STRATEGY_SKILL_NAME}`);
    expect(frontMatter).toContain("license: Apache-2.0");
    expect(frontMatter).toContain("author: jonasotoaguilar");
    expect(SUPERSEDED_CHAINED_PR_SKILL_NAME).toBe("gentle-ai-chained-pr");
  });

  it("triggers for single PRs too, so branch-pr can be removed", () => {
    const text = skillText();
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(frontMatter).toMatch(/Trigger: single PR, create\/open a PR/);
    expect(text).toContain("Load for a single PR");
  });

  it("follows the skill style-guide section order and stays lean", () => {
    const text = skillText();
    let last = -1;
    for (const heading of SECTION_ORDER) {
      const index = text.indexOf(`\n${heading}\n`);
      expect(index, heading).toBeGreaterThan(last);
      last = index;
    }
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4000);
    expect(Buffer.byteLength(mergeText(), "utf8")).toBeLessThanOrEqual(3000);
    expect(Buffer.byteLength(fixText(), "utf8")).toBeLessThanOrEqual(3000);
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
    expect(parsed?.readFirst).toEqual(["pr_publish"]);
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
        loadedSkills: [{ name: "pr-strategy", filePath: SKILL_FILE, baseDir: SKILL_DIR }],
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

  it("tells the agent to call pr_publish from codemode and links the references", () => {
    const text = skillText();
    expect(text).toContain("tools.pr_publish");
    expect(text).toContain("codemode");
    expect(text).toContain("references/merge.md");
    expect(text).toContain("references/rebase-fix.md");
    expect(existsSync(MERGE_FILE)).toBe(true);
    expect(existsSync(FIX_FILE)).toBe(true);
    expect(existsSync(path.join(SKILL_DIR, "references", "merge-and-fix.md"))).toBe(false);
    expect(existsSync(path.join(SKILL_DIR, "references", "single-pr.md"))).toBe(false);
    expect(existsSync(path.join(SKILL_DIR, "assets"))).toBe(false);
    expect(text).not.toContain("chained_pr");
  });

  it("never sends the agent to the PR template or to reviewing commits", () => {
    const text = skillText();
    expect(text).not.toMatch(/template/i);
    expect(text).not.toMatch(/squash|amend|rewrite|preflight|Risk trailer/i);
    expect(text).not.toMatch(/every commit|commit (?:message|description|guard)/i);
  });

  it("states the candidate rule once, with the mode table", () => {
    const text = skillText();
    expect(text).toContain("> 2 commits");
    expect(text).toContain("> 400");
    expect(text).toContain("git diff --numstat");
    expect(text).toContain("lockfile");
    expect(text.split("> 2 commits").length - 1).toBe(1);
  });

  it("states the four-mode decision rule exactly once", () => {
    const text = skillText();
    const occurrences = (needle: string) => text.split(needle).length - 1;
    expect(occurrences("| `ask` |")).toBe(1);
    expect(text).toContain("candidate → ask the user");
    expect(text).toMatch(/ask[^\n]*choose with the user/);
    expect(text).toMatch(/ask[^\n]*pass (the chosen )?`?strategy/);
    expect(text).toContain("single-pr always offered");
    expect(occurrences("single-pr always offered")).toBe(1);
    expect(text).toContain("| `single-pr` | always `single-pr`, even for a candidate |");
    expect(text).toContain("| `stacked-main` | candidate → `stacked-to-main`; else `single-pr` |");
    expect(text).toContain(
      "| `feature-main` | candidate → `feature-branch-chain`; else `single-pr` |",
    );
    expect(text).toContain("mode active: <mode>");
  });

  it("documents the fields to fill and how (body, checks, issue, base, workspace, branch, strategy)", () => {
    const text = skillText();
    expect(text).toContain("### Fields");
    for (const field of [
      "`branch`",
      "`strategy`",
      "`body`",
      "`checks`",
      "`issue`",
      "`base`",
      "`workspace`",
    ]) {
      expect(text, field).toContain(field);
    }
    expect(text).toMatch(/mandatory for `feature-branch-chain`/);
    expect(text).toContain("ignored by `stacked-to-main`");
    expect(text).toContain("`[{ item, note? }]`");
    expect(text).toContain("`[]` if none passed");
    expect(text).toContain("pass only those that passed");
    expect(text).toContain("says the repo has no checklist sections and then pass `[]`");
    expect(text).toContain("On a checklist refusal, retry with the passed items it lists.");
    expect(text).toContain("`Closes #N`");
    // S3/S4: strategy is optional; the active mode applies when omitted.
    expect(text).toMatch(/`strategy`[^\n]*optional/);
    expect(text).toMatch(/omit[^\n]*active mode applies/);
    expect(text).toMatch(/`ask`[^\n]*choose with the user[^\n]*pass/);
  });

  it("states the post-change comment-vs-edit rule once in the fix reference", () => {
    const text = skillText();
    const merge = mergeText();
    const fix = fixText();
    expect(text).not.toMatch(/refresh/i);
    expect(merge).not.toMatch(/refresh/i);
    expect(fix).not.toMatch(/refresh/i);
    for (const needle of [
      "gh pr comment",
      "gh pr edit",
      "gh stack view --json",
      "gh stack rebase --upstack",
      "git rebase --onto",
      "git push --force-with-lease",
    ]) {
      expect(`${text}\n${merge}\n${fix}`, needle).toContain(needle);
    }
    const workflow = `${text}\n${merge}\n${fix}`;
    const count = (needle: string) => workflow.split(needle).length - 1;
    expect(count("gh pr comment")).toBe(1);
    // Body edit in rebase-fix plus `--base` retargets in merge.md.
    expect(count("gh pr edit")).toBeGreaterThanOrEqual(2);
    expect(workflow).toContain("`gh stack view --json`");
  });

  it("requires confirmed non-membership and chained bases before manual rebase", () => {
    const reference = fixText();
    const detection = reference.split("### Chain:")[1]?.split("## Conflicts")[0] ?? "";
    const routes = detection.split("\n").filter((line) => line.startsWith("- **"));
    expect(routes).toHaveLength(3);
    const [tracked, manual, stop] = routes;
    expect(tracked).toMatch(/Entry exists.*gh stack rebase --upstack.*gh stack sync/);
    expect(manual).toMatch(
      /exits 2 saying the current branch is not part of a stack.*and the layer PR bases chain to another layer branch.*git rebase --onto.*git push --force-with-lease/,
    );
    expect(manual).toContain("backend: gh");
    expect(stop).toMatch(
      /Any other lookup outcome.*detached HEAD.*PR bases are chained.*stop and report.*never rebase/,
    );
    expect(reference.split("## Exit codes")[1]).toMatch(
      /is not part of a stack.*manual rebase above.*any other exit-2 message is a lookup error and stops the flow/,
    );
  });

  it("states gh stack is optional with a plain-gh fallback and backend reporting", () => {
    const text = skillText();
    expect(text).toContain("`backend: gh stack` or `backend: gh`");
    expect(text).toContain("plain `gh`");
    expect(text).toContain("falls back to plain `gh`");
    expect(text.split("Exit 9").length - 1).toBe(1);
    expect(text).not.toContain("Chains need `gh stack`");
    expect(text).not.toContain("never hand-build");
    expect(text).not.toContain("code=9");
  });

  it("documents the omitted-strategy contract in its execution steps (S3)", () => {
    const text = skillText();
    expect(text).toMatch(/omit `strategy`[^\n]*active mode/);
    expect(text).toMatch(/`ask` mode[^\n]*chosen with the user/);
  });

  it("documents the workspace rule once and shows a parseable call without strategy", () => {
    const text = skillText();
    expect(text).toContain(
      "Pass `workspace` with the worktree path when the branch lives in a worktree; omit it only when the work is in the primary checkout.",
    );
    expect(text.split("the branch lives in a worktree").length - 1).toBe(1);
    const example = /^1\..*?`(await tools\.pr_publish\(.*?\))`/m.exec(text)?.[1];
    expect(example).toBeDefined();
    expect(() => new Script(`async () => { ${example}; }`)).not.toThrow();
    const call = text.match(/`(await tools\.pr_publish\(\{ branch:[^`]*)`/)?.[1] ?? "";
    expect(call).not.toContain("strategy:");
    expect(call).toMatch(/body: \[/);
  });

  it("merge reference keeps single-PR merges on the repository merge policy", () => {
    const merge = mergeText();
    expect(merge).toContain("plain `gh pr merge <pr-number>`");
    expect(merge).not.toContain("`gh pr merge <pr-number> --merge`");
    expect(merge).toContain("repository's merge policy");
    expect(merge).toContain("required checks are green");
    expect(merge).toContain("gh stack merge <top-pr-number> --yes --merge");
    expect(merge).toContain("gh pr ready <tracker-pr-number>");
    // Both backends: stack chains merge with `gh stack merge` (plain
    // `gh pr merge` is rejected for stack PRs); plain-`gh` chains merge
    // bottom-up with explicit `--base` retargets and rebases as needed.
    expect(merge).toContain("backend: gh stack");
    expect(merge).toContain("backend: gh");
    expect(merge).toContain("`gh pr merge` is rejected");
    expect(merge).toContain("gh pr view <pr-number> --json baseRefName,headRefName,state");
    expect(merge).toContain("gh pr edit <next-pr-number> --base");
    expect(merge).toContain("git rebase --onto");
    expect(merge).toContain("git push --force-with-lease");
    expect(merge).toContain("gh pr merge <tracker-pr-number> --merge");
    expect(merge).not.toContain("recommend single PR");
    expect(merge).not.toContain("never build a chain by hand");
    expect(merge).not.toContain("`9`:");
  });

  it("states each rule once and never names the hidden superseded skill", () => {
    const text = skillText();
    expect(text).not.toContain("gentle-ai-chained-pr");
    expect(text).not.toMatch(/Do not follow/i);
    expect(text.split("candidate →").length - 1).toBe(4);
    expect(text.split("await tools.pr_publish({ branch:").length - 1).toBe(1);
  });
});

describe("llm-design skill root correction (S5)", () => {
  const LLM_DIR = fileURLToPath(new URL("../../../docs/skills/llm-design", import.meta.url));
  const read = (rel: string) => readFileSync(path.join(LLM_DIR, rel), "utf8");

  it("applies to every LLM surface, not only skills", () => {
    const text = read("SKILL.md");
    expect(text).toMatch(/every LLM surface/);
    expect(text).toMatch(/not (only|just) skills/);
  });

  it("puts deterministic choices in the tool/schema/handler and calls prohibition-only patches out", () => {
    const skill = read("SKILL.md");
    expect(skill).toMatch(/eterministic choices/);
    expect(skill).toMatch(/tool\/schema\/handler|schema\/handler|tool, schema/);
    expect(skill).toMatch(/patch/);
    expect(skill).toMatch(/move (?:the decision|it) into the (?:tool\/schema\/)?handler/);
    expect(Buffer.byteLength(skill, "utf8")).toBeLessThanOrEqual(4000);
  });

  it.each([
    "references/tools.md",
    "references/guards-reminders.md",
    "references/llm-behavior.md",
    "references/skills.md",
  ])("owner-layer rule and patch warning in %s", (rel) => {
    const text = read(rel);
    expect(text, rel).toMatch(/deterministic|config\/state/);
    expect(text, rel).toMatch(/tool\/schema\/handler|handler|tool contract/);
    expect(text, rel).toMatch(/patch/);
  });
});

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

describe("pr-strategy skill package", () => {
  it("declares the skill name the compatibility filter hides gentle-ai-chained-pr for", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(frontMatter).toContain(`name: ${PR_STRATEGY_SKILL_NAME}`);
    expect(frontMatter).toContain("license: Apache-2.0");
    expect(frontMatter).toContain("author: jonasotoaguilar");
    expect(SUPERSEDED_CHAINED_PR_SKILL_NAME).toBe("gentle-ai-chained-pr");
  });

  it("triggers for single PRs too, so branch-pr can be removed", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(frontMatter).toMatch(/Trigger: single PR, create\/open a PR/);
    expect(text).toContain("Load for a single PR");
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
        loadedSkills: [{ name: "pr-strategy", filePath: SKILL_FILE, baseDir: SKILL_DIR }],
        roots: { project: [path.join(cwd, ".pi", "skills")], global: [] },
      });
      const entry = (updated.global as Record<string, { hooks?: unknown }> | null | undefined)?.[
        SKILL_FILE
      ];
      expect(entry?.hooks).toEqual({ ...CANONICAL_HOOKS, readFirst: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tells the agent to call pr_publish from codemode and links an existing reference", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain("tools.pr_publish");
    expect(text).toContain("codemode");
    expect(text).toContain("references/merge.md");
    expect(text).toContain("references/rebase-fix.md");
    expect(existsSync(path.join(SKILL_DIR, "references", "merge.md"))).toBe(true);
    expect(existsSync(path.join(SKILL_DIR, "references", "rebase-fix.md"))).toBe(true);
    expect(existsSync(path.join(SKILL_DIR, "references", "merge-and-fix.md"))).toBe(false);
  });

  it("keeps SKILL.md within the style-guide budget", () => {
    const bytes = Buffer.byteLength(readFileSync(SKILL_FILE), "utf8");
    expect(bytes).toBeLessThanOrEqual(4000);
  });

  it("ships the generic base template with exactly the four S1 sections", () => {
    const templatePath = path.join(SKILL_DIR, "assets", "PULL_REQUEST_TEMPLATE.md");
    expect(existsSync(templatePath)).toBe(true);
    const text = readFileSync(templatePath, "utf8");
    const headings = text
      .split("\n")
      .filter((line) => line.startsWith("## "))
      .map((line) => line.trim());
    expect(headings).toEqual([
      "## Linked Issue",
      "## What and why",
      "## How it was tested",
      "## Checklist",
    ]);
    expect(text).toContain("Closes #");
    expect(text).not.toContain("Chain Context");
    expect(text).not.toContain("Chain Overview");
    expect(text).toContain("What changes for the user, and why");
    expect(text).toContain("Commands, systems you tried it on");
    expect(text).toContain("Replace the # above with the issue number");
    expect(text).toContain("Mark only the items that actually passed");
  });

  it("ships the generic transversal checklist items from L9", () => {
    const text = readFileSync(path.join(SKILL_DIR, "assets", "PULL_REQUEST_TEMPLATE.md"), "utf8");
    for (const item of [
      "- [ ] CI passes (tests, lint, typecheck)",
      "- [ ] Formatting checked",
      "- [ ] No secrets or credentials added",
      "- [ ] Behavior changes covered by tests",
      "- [ ] No unrelated changes outside the requested scope",
    ]) {
      expect(text).toContain(item);
    }
  });

  it("states the candidate rule once, in the mode table", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain("> 2 commits");
    expect(text).toContain("> 400");
    expect(text).toContain("git diff --numstat");
    expect(text).toContain("lockfile");
    // single-pr requires exactly one commit: >1 commit below the candidate threshold must
    // squash to one commit for single-pr; the rule is stated once (S11/S12 dedupe).
    expect(text).toContain("more than one commit below it: squash to one commit for single-pr");
    expect(text.match(/> 2 commits/g) ?? []).toHaveLength(1);
    expect(text).not.toContain("or pick a chain");
    expect(text).not.toContain("1 commit (any size) or <= 400 lines");
    expect(text).not.toContain("1 commit (any size) or `<= 400` lines");
  });

  it("states the four-mode decision rule exactly once and drops the old ask wording (S11/S12)", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const occurrences = (needle: string) => text.split(needle).length - 1;
    expect(occurrences("| `ask` |")).toBe(1);
    expect(text).toContain("candidate → ask the user");
    expect(text).toContain("single-pr always offered");
    expect(occurrences("single-pr always offered")).toBe(1);
    expect(text).toContain("| `single-pr` | always `single-pr`, even for a candidate |");
    expect(text).toContain("| `stacked-main` |");
    expect(text).toContain("candidate → `stacked-to-main`");
    expect(text).toContain("| `feature-main` |");
    expect(text).toContain("candidate → `feature-branch-chain`");
    expect(text).not.toContain("Never choose the strategy yourself");
    expect(text).not.toContain("no question");
    expect(text).toContain("mode active: <mode>");
  });

  it("states the post-commit comment-vs-edit rule once, with no refresh anywhere (S14/S15)", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const merge = readFileSync(path.join(SKILL_DIR, "references", "merge.md"), "utf8");
    const fix = readFileSync(path.join(SKILL_DIR, "references", "rebase-fix.md"), "utf8");
    expect(text).not.toMatch(/refresh/i);
    expect(merge).not.toMatch(/refresh/i);
    expect(fix).not.toMatch(/refresh/i);
    for (const needle of [
      "gh pr comment",
      "gh pr edit",
      "gh stack view",
      "gh stack rebase --upstack",
      "git rebase --onto",
      "git push --force-with-lease",
    ]) {
      expect(`${text}\n${merge}\n${fix}`, needle).toContain(needle);
    }
    expect(text).not.toContain("Never hand-edit per-layer PR bodies");
    const workflow = `${text}\n${merge}\n${fix}`;
    const count = (needle: string) => workflow.split(needle).length - 1;
    expect(count("gh pr comment")).toBe(1);
    expect(count("gh pr edit")).toBe(1);
    expect(workflow).not.toMatch(/\b(?:Run|check) `gh stack view`/i);
    expect(workflow).toContain("`gh stack view --json`");
    expect(workflow).not.toMatch(/`gh stack sync` \(or `gh stack push`\)/);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4000);
  });

  it("requires confirmed non-membership and chained bases before manual rebase (S15)", () => {
    const reference = readFileSync(path.join(SKILL_DIR, "references", "rebase-fix.md"), "utf8");
    const detection = reference.split("### Chain:")[1]?.split("## Conflicts")[0] ?? "";
    const routes = detection.split("\n").filter((line) => line.startsWith("- **"));
    expect(routes).toHaveLength(3);
    const [tracked, manual, stop] = routes;
    expect(tracked).toMatch(/Entry exists.*gh stack rebase --upstack.*gh stack sync/);
    expect(manual).toMatch(
      /exits 2 saying the current branch is not part of a stack.*and the layer PR bases chain to another layer branch.*git rebase --onto.*git push --force-with-lease/,
    );
    expect(stop).toMatch(
      /Any other lookup outcome.*detached HEAD.*PR bases are not chained.*stop and report.*never rebase/,
    );
    expect(reference.split("## Exit codes")[1]).toMatch(
      /is not part of a stack.*manual rebase above.*any other exit-2 message is a lookup error and stops the flow/,
    );
  });

  it("states the exit-9 instruction exactly once (S12 round 8)", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const occurrences = (needle: string) => text.split(needle).length - 1;
    expect(occurrences("Exit 9")).toBe(1);
    expect(text).not.toContain("code=9");
    expect(text).not.toContain("Bodies need regeneration");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4000);
  });

  // Superseded by S7/S8: single PRs go through pr_publish (tool-assembled), not plain gh pr create or a single-pr reference.
  it("states the single-pr path: the tool assembles the body from the repo checklist sections", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain("no template reading needed");
    expect(text).toContain("The tool assembles the body from the repo checklist sections");
    expect(text).toContain("`Closes #N`");
    expect(text).toContain("`Type` marking");
    expect(text).not.toContain("references/single-pr.md");
    expect(text).not.toContain("gh pr create --repo");
  });

  it("documents mandatory checks for repo checklist sections, marked on the main PR and at body end", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain(
      "`checks` is mandatory when the repo PR template has checklist sections",
    );
    expect(text).toContain("pass only the items that passed");
    expect(text).toContain("note");
    expect(text).toContain("items ending in `:`");
    expect(text).toContain("`checks: []` when none passed");
    expect(text).toContain("must be omitted otherwise");
    expect(text).toContain("at the end of the body with `Type` marked");
    expect(text).toContain("last layer for `stacked-to-main`");
    expect(text).toContain("tracker for `feature-branch-chain`");
  });

  it("states each rule once and never names the hidden superseded skill", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).not.toContain("gentle-ai-chained-pr");
    expect(text).not.toMatch(/Do not follow/i);
    const occurrences = (needle: string) => text.split(needle).length - 1;
    expect(occurrences("candidate →")).toBe(6);
    expect(text).not.toContain("Never hand-edit per-layer PR bodies");
    expect(occurrences("await tools.pr_publish({ branch:")).toBe(1);
  });

  // Superseded by S7/S8: delivery (target, issue link, labels) is the tool's job; the skill states the body and merge rules.
  it("covers the single-PR delivery rules now owned by the tool and the merge reference", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain("commands/systems actually run");
    expect(text).toContain("`Closes #N`");
    expect(text).toContain("labels it");
    const merge = readFileSync(path.join(SKILL_DIR, "references", "merge.md"), "utf8");
    // Single-PR merge defers to the repository merge policy; no unconditional --merge.
    expect(merge).toContain("plain `gh pr merge <pr-number>`");
    expect(merge).not.toContain("`gh pr merge <pr-number> --merge`");
    expect(merge).toContain("repository's merge policy");
    expect(merge).toContain("squash or rebase");
    expect(merge).toContain("required checks are green");
  });

  it("does not teach commit format, but states the single-PR conventional title path", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    // Skill is read at delivery time: no commit-format teaching (S2).
    expect(text).not.toMatch(/Risk trailer/);
    expect(text).not.toMatch(/`Risk:`/);
    expect(text).not.toMatch(/bash commit guard/);
    expect(text).not.toMatch(/Commits need a conventional/);
    expect(text).not.toMatch(/amend the commit message/);
    expect(text).not.toMatch(/refuses the chain listing offenders/);
    // Superseded by S7: the single commit's subject is the conventional PR title (S1 path now via the tool).
    expect(text).toContain("exactly one conventional commit (title = its subject)");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4000);
  });

  it("ships a parseable codemode build example", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const example = /^1\..*?`(await tools\.pr_publish\(.*?\))`/m.exec(text)?.[1];
    expect(example).toBeDefined();
    expect(() => new Script(`async () => { ${example}; }`)).not.toThrow();
  });

  it("names pr_publish, states single-pr body rules, and ships no single-pr reference (S7/S8)", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    expect(text).toContain("tools.pr_publish");
    expect(text).not.toContain("chained_pr");
    expect(text).toContain("`single-pr`");
    expect(text).toMatch(/body[^\n]*mandatory[^\n]*single-pr|single-pr[^\n]*body[^\n]*mandatory/);
    expect(text).toMatch(/whatAndWhy/);
    expect(text).toMatch(/how it was tested/i);
    expect(existsSync(path.join(SKILL_DIR, "references", "single-pr.md"))).toBe(false);
    expect(text).not.toContain("references/single-pr.md");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4000);
    const merge = readFileSync(path.join(SKILL_DIR, "references", "merge.md"), "utf8");
    expect(merge).toContain("pr_publish` only publishes");
    expect(merge).not.toContain("chained_pr");
    expect(merge).toMatch(/single-pr[^\n]*gh pr merge|gh pr merge/);
  });

  it("documents the workspace build field and its rule once (S17)", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const merge = readFileSync(path.join(SKILL_DIR, "references", "merge.md"), "utf8");
    const call = text.match(/`(await tools\.pr_publish\(\{[^`]*single-pr[^`]*)`/)?.[1] ?? "";
    expect(call).toContain("workspace:");
    expect(text).toContain(
      "If the work or branch lives in a worktree, pass `workspace` with that path",
    );
    expect(text).toContain("leave it empty only when the work is in the primary checkout");
    expect(text.split("If the work or branch lives in a worktree").length - 1).toBe(1);
    expect(merge).toContain("`workspace`");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4000);
  });

  // Superseded by S7: the execution example is the pr_publish single-pr call with its mandatory body.
  it("shows a single-pr call with strategy and body", () => {
    const text = readFileSync(SKILL_FILE, "utf8");
    const call = text.match(/`(await tools\.pr_publish\(\{[^`]*single-pr[^`]*)`/)?.[1] ?? "";
    expect(call).toContain('strategy: "single-pr"');
    expect(call).toMatch(/body: \[/);
  });
});

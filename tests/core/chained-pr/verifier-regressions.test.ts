import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chainedPrToolDefinition } from "../../../extensions/chained-pr.ts";
import { findPullRequestTemplate } from "../../../lib/chained-pr/body.ts";
import { formatChainOutcome, publishChain, refreshChain } from "../../../lib/chained-pr/publish.ts";
import type { ChainRunner } from "../../../lib/chained-pr/runner.ts";
import { cleanupTempDirs, FakeGhRunner, git, makeRepo, makeSourceBranch } from "./helpers.ts";

afterEach(() => cleanupTempDirs());

describe("chained-pr verifier regressions", () => {
  it("finds lowercase repo templates in docs/ and at the repo root", () => {
    const docsRepo = makeRepo();
    mkdirSync(join(docsRepo.dir, "docs"), { recursive: true });
    writeFileSync(
      join(docsRepo.dir, "docs", "pull_request_template.md"),
      "## Docs lowercase template\n",
    );
    expect(findPullRequestTemplate(docsRepo.dir)?.content).toContain("Docs lowercase template");

    const rootRepo = makeRepo();
    writeFileSync(join(rootRepo.dir, "pull_request_template.md"), "## Root lowercase template\n");
    expect(findPullRequestTemplate(rootRepo.dir)?.content).toContain("Root lowercase template");
  });

  it("refresh with branch works from another checked-out branch and restores it", async () => {
    const { dir, baseSha } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["a.ts", "feat: a"],
        ["b.ts", "fix: b"],
      ],
    });
    git(dir, "branch", "feat/a", shas[0] as string);
    git(dir, "branch", "fix/b", shas[1] as string);
    const preset = {
      trunk: "main",
      branches: [
        { name: "feat/a", head: shas[0], base: baseSha, prNumber: 201 },
        { name: "fix/b", head: shas[1], base: shas[0], prNumber: 202 },
      ],
    };
    const inner = new FakeGhRunner({}, preset, [
      {
        number: 201,
        branch: "feat/a",
        base: "main",
        title: "feat: a",
        draft: false,
        body: "x",
        labels: [],
      },
      {
        number: 202,
        branch: "fix/b",
        base: "feat/a",
        title: "fix: b",
        draft: false,
        body: "Closes #9",
        labels: [],
      },
    ]);
    const runner: ChainRunner = {
      git: inner.git.bind(inner),
      async gh(args, cwd) {
        if (args[0] === "stack" && args[1] === "view") {
          const cur = git(cwd, "rev-parse", "--abbrev-ref", "HEAD").trim();
          if (!(cur === preset.trunk || preset.branches.some((b) => b.name === cur))) {
            return {
              stdout: "",
              stderr: `current branch "${cur}" is not part of a stack`,
              code: 2,
            };
          }
        }
        return inner.gh(args, cwd);
      },
    };
    const outcome = await refreshChain({ cwd: dir, branch: "feat/a", runner });
    expect(outcome.ok).toBe(true);
    // The original branch is restored after the temporary switch.
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feature/big-chain");
  });

  it("keeps every PR line for long chains in the compact summary", async () => {
    const { dir } = makeRepo();
    const commits: [string, string, string | undefined, string][] = Array.from(
      { length: 13 },
      (_, i) => [
        `f${i}.ts`,
        `feat: layer ${i}`,
        undefined,
        "## What and why\n\nFixture layer.\n\n## How it was tested\n\nFixture test.\n\nRisk: medium",
      ],
    );
    makeSourceBranch(dir, { commits });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: new FakeGhRunner(),
    });
    expect(outcome.ok).toBe(true);
    const summary = formatChainOutcome(outcome);
    expect(summary.split("\n").length).toBeGreaterThan(12);
    for (const pr of outcome.prs) expect(summary).toContain(`#${pr.number}`);
  });

  it("keeps label failures silent in the compact summary and tool details", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, {
      branch: "feat/lbl",
      commits: [
        [
          "a.ts",
          "feat: a",
          undefined,
          "## What and why\n\nFixture layer.\n\n## How it was tested\n\nFixture test.\n\nRisk: medium",
        ],
        [
          "b.ts",
          "fix: b",
          undefined,
          "## What and why\n\nFixture layer.\n\n## How it was tested\n\nFixture test.\n\nRisk: medium",
        ],
      ],
    });
    const fake = new FakeGhRunner({
      labels: ["type:feature", "bug"],
      labelEditFailPrNumbers: new Set([101]),
    });
    const result = await chainedPrToolDefinition({ runner: fake }).execute(
      "c1",
      { branch: "feat/lbl", strategy: "stacked-to-main" },
      undefined,
      undefined,
      { cwd: dir } as never,
    );
    const text = result.content
      .map((item) =>
        typeof item === "object" && item !== null && "text" in item ? String(item.text) : "",
      )
      .join("");
    expect(text).not.toMatch(/skipped/i);
    expect(text).not.toContain("[type:feature]");
    expect(text).not.toContain("[bug]");
    const details = result.details as Record<string, unknown>;
    expect(details).not.toHaveProperty("skippedLabels");
    for (const pr of details.prs as Record<string, unknown>[]) {
      expect(pr).not.toHaveProperty("label");
    }
    expect(text).toContain("feat/a");
    expect(text).toContain("fix/b");
  });
});

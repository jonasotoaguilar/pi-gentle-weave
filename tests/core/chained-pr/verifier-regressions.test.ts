import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prPublishToolDefinition } from "../../../extensions/chained-pr.ts";
import { findPullRequestTemplate } from "../../../lib/chained-pr/body.ts";
import { formatChainOutcome, publishChain } from "../../../lib/chained-pr/publish.ts";
import {
  cleanupTempDirs,
  FakeGhRunner,
  git,
  makeRepo,
  makeSourceBranch,
  writeRepoTemplate,
} from "./helpers.ts";

afterEach(() => cleanupTempDirs());

const BODY_CORE =
  "What and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium";
const BODY_API =
  "What and why:\nAdd the api module.\n\nHow it was tested:\nRan api tests.\n\nRisk: medium";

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
      checks: [],
      runner: new FakeGhRunner(),
    });
    expect(outcome.ok).toBe(true);
    const summary = formatChainOutcome(outcome);
    expect(summary.split("\n").length).toBeGreaterThan(12);
    for (const pr of outcome.prs) expect(summary).toContain(`#${pr.number}`);
  });

  it("keeps label failures silent in the compact summary and tool details", async () => {
    const { dir } = makeRepo();
    const fixtureBody =
      "## What and why\n\nFixture layer.\n\n## How it was tested\n\nFixture test.\n\nRisk: medium";
    makeSourceBranch(dir, {
      branch: "feat/lbl",
      // S11 round 6: a chain candidate (>2 commits, >400 authored lines) so the mode gate accepts the chain.
      commits: [
        ["a.ts", "feat: a", "a\n".repeat(200), fixtureBody],
        ["b.ts", "fix: b", "b\n".repeat(200), fixtureBody],
        ["c.ts", "feat: c", "c\n".repeat(200), fixtureBody],
      ],
    });
    const fake = new FakeGhRunner({
      labels: ["type:feature", "bug"],
      labelEditFailPrNumbers: new Set([101]),
    });
    const result = await prPublishToolDefinition({ runner: fake }).execute(
      "c1",
      { branch: "feat/lbl", strategy: "stacked-to-main", checks: [] },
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

describe("chained-pr verifier regressions round 5", () => {
  it("published tracker does not turn supplied prose into a Linked Issue (S4)", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, {
      branch: "feature/big-chain",
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    const fake = new FakeGhRunner();
    const published = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      checks: [],
      body: ["Output contains `Refs #123`.", "No test runs yet."],
      runner: fake,
    });
    expect(published.ok).toBe(true);
    const tracker = published.mainPr?.number as number;
    expect(fake.bodies.get(tracker) ?? "").not.toContain("Closes #123");
    const body = fake.bodies.get(tracker) ?? "";
    expect(body).toContain("Output contains `Refs #123`.");
    expect(body).not.toContain("Closes #123");
  });

  it("published tracker does not recover checks from the supplied prose (S4)", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, "## Test plan\n\n- [ ] Unit tests\n");
    makeSourceBranch(dir, {
      branch: "feature/big-chain",
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    const fake = new FakeGhRunner();
    const published = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      checks: [],
      body: ["Migration tasks:\n\n- [x] Unit tests", "No test runs yet."],
      runner: fake,
    });
    expect(published.ok).toBe(true);
    const tracker = published.mainPr?.number as number;
    const body = fake.bodies.get(tracker) ?? "";
    const checklistTail = body.slice(body.lastIndexOf("## Test plan"));
    expect(checklistTail).toContain("- [ ] Unit tests");
    expect(checklistTail).not.toContain("- [x] Unit tests");
  });

  it("single-pr publish refuses when the ls-remote lookup fails and never pushes unleased (S7)", async () => {
    const { dir, bareDir } = makeRepo();
    makeSourceBranch(dir, {
      branch: "feat/single-one",
      commits: [["src/one.ts", "feat(one): add the one", "export const one = 1;\n", BODY_CORE]],
    });
    git(dir, "remote", "set-url", "origin", "/nonexistent/chained-pr-missing.git");
    git(dir, "remote", "set-url", "--push", "origin", bareDir);
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feat/single-one",
      strategy: "single-pr",
      checks: [],
      body: ["Whole PR why.", "Whole PR tested."],
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/ls-remote/);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(git(dir, "ls-remote", bareDir, "refs/heads/feat/single-one").trim()).toBe("");
  });
});

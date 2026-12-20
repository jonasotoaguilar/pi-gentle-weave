import { afterEach, describe, expect, it } from "vitest";
import { formatChainOutcome, publishChain, refreshChain } from "../../../lib/chained-pr/publish.ts";
import {
  branchExists,
  branchSha,
  cleanupTempDirs,
  commitFile,
  FakeGhRunner,
  git,
  makeRepo,
  makeSourceBranch,
  writeRepoTemplate,
} from "./helpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const REPO_TEMPLATE = `## Checklist

- [ ] cargo fmt
- [ ] cargo test

## Security

- [ ] Adds dependencies: which and why:
- [ ] None of the above
`;

const REALISTIC_TEMPLATE = `## Type

- [ ] \`feat\` — new behavior
- [ ] \`fix\` — bug fix
- [ ] \`docs\` — documentation only
- [ ] \`refactor\` / \`test\` / \`chore\` — no behavior change
- [ ] Breaking change (public command, config, hook contract or on-disk format)

## Test plan

- [ ] Tests cover each rule this PR changes (RED observed before the fix)
- [ ] Lint, type check and tests pass locally
- [ ] Docs and help text updated where behavior changed
- [ ] No credentials or private paths in code, fixtures or logs
`;

const BODY_CORE =
  "What and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium";
const BODY_API =
  "What and why:\nAdd the api module.\n\nHow it was tested:\nRan api tests.\n\nRisk: medium";
const BODY_GUIDE =
  "What and why:\nDocument the guide.\n\nHow it was tested:\nProofread the guide.\n\nRisk: low";

const THREE_COMMITS: [string, string, string?, string?][] = [
  ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
  ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
  ["docs/guide.md", "docs: document the guide", "# guide\n", BODY_GUIDE],
];

describe("publishChain preflight", () => {
  it("rejects a single-commit branch pointing to a plain single PR, creating nothing", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: [["one.ts", "feat: only one"]] });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/single PR/);
    expect(outcome.recommendation).toBe("single-pr");
    expect(branchExists(dir, "feat/only-one")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
  });

  it("rejects non-conventional commits listing the offender, creating nothing", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, {
      commits: [
        ["a.ts", "feat: good one"],
        ["b.ts", "just a random message"],
      ],
    });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/just a random message/);
    expect(branchExists(dir, "feat/good-one")).toBe(false);
  });

  it("rejects merge commits, creating nothing", async () => {
    const { dir } = makeRepo();
    git(dir, "checkout", "-b", "side", "--quiet");
    commitFile(dir, "side.ts", "side\n", "feat: side work");
    git(dir, "checkout", "-b", "feature/big-chain", "main", "--quiet");
    commitFile(dir, "a.ts", "a\n", "feat: first layer");
    // Non-fast-forward merge of `side` into the source branch.
    git(dir, "merge", "--no-ff", "-m", "Merge branch 'side'", "side", "--quiet");
    commitFile(dir, "b.ts", "b\n", "fix: second layer");
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/merge commit/i);
    expect(branchExists(dir, "feat/first-layer")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
  });

  it("rejects a missing source branch", async () => {
    const { dir } = makeRepo();
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/does-not-exist",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/does-not-exist.*does not exist/);
  });

  it("rejects a dirty worktree", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    commitFile(dir, "dirty.txt", "dirty\n", "chore: temp"); // committed, then dirty below
    git(dir, "reset", "--soft", "HEAD~1", "--quiet");
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/not clean/);
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
  });

  it("rejects when a planned layer branch already exists locally", async () => {
    const { dir } = makeRepo();
    const shas = makeSourceBranch(dir, { commits: THREE_COMMITS });
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/already exist/);
    expect(outcome.error).toMatch(/feat\/add-the-core/);
    // No further layer branches may be created.
    expect(branchExists(dir, "feat/add-the-api")).toBe(false);
  });

  it("rejects ambiguous remotes with a clear error", async () => {
    const { dir } = makeRepo({ extraRemotes: ["upstream"] });
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/multiple git remotes/);
    expect(outcome.error).toMatch(/origin/);
    expect(outcome.error).toMatch(/upstream/);
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
  });
});

describe("publishChain stacked-to-main", () => {
  it("publishes layers at cumulative SHAs with per-layer bodies, labels and issue only on the main PR", async () => {
    const { dir } = makeRepo();
    const shas = makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner({
      labels: ["feat", "feature", "type:feature", "docs"],
      issueLabels: ["docs"],
    });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      issue: 42,
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.mainPr?.branch).toBe("docs/document-the-guide");

    // Layer branches at cumulative SHAs.
    expect(branchSha(dir, "feat/add-the-core")).toBe(shas[0]);
    expect(branchSha(dir, "feat/add-the-api")).toBe(shas[1]);
    expect(branchSha(dir, "docs/document-the-guide")).toBe(shas[2]);

    // gh stack init/submit arguments.
    const initCalls = fake.callsWith(["stack", "init"]);
    expect(initCalls).toHaveLength(1);
    expect(initCalls[0]?.args).toEqual([
      "stack",
      "init",
      "--base",
      "main",
      "feat/add-the-core",
      "feat/add-the-api",
      "docs/document-the-guide",
    ]);
    const submitCalls = fake.callsWith(["stack", "submit"]);
    expect(submitCalls.map((c) => c.args)).toEqual([["stack", "submit", "--auto", "--open"]]);

    // PRs, labels: most specific label wins (type:feature > feature > feat).
    expect(outcome.prs.map((p) => p.branch)).toEqual([
      "feat/add-the-core",
      "feat/add-the-api",
      "docs/document-the-guide",
    ]);
    expect(outcome.prs.every((p) => p.draft === false)).toBe(true);
    expect(fake.prByBranch.get("feat/add-the-core")?.labels).toEqual(["type:feature"]);
    expect(fake.prByBranch.get("feat/add-the-api")?.labels).toEqual(["type:feature"]);
    expect(fake.prByBranch.get("docs/document-the-guide")?.labels).toEqual(["docs"]);
    expect(outcome).not.toHaveProperty("skippedLabels");

    // Bodies differ per layer, carry Chain Context/diagram; issue only on last. PR numbers are the allocated ones (101..103).
    const bodies = outcome.prs.map((p) => fake.bodies.get(p.number) ?? "");
    for (const body of bodies) {
      expect(body).toContain("## Chain Context");
      expect(body).toContain("## Chain Overview");
      expect(body).toContain("📍");
      expect(body).not.toContain("## This layer");
      expect(body).not.toContain("## Scope");
      expect(body).not.toContain("## Review notes");
      expect(body).not.toContain("| File | Status | Additions | Deletions |");
    }
    expect(bodies[0]).toContain("| Follow-up | #102 |");
    expect(bodies[0]).toContain("| Depends on | — |");
    expect(bodies[1]).toContain("| Depends on | #101 |");
    expect(bodies[1]).toContain("| Follow-up | #103 |");
    expect(bodies[2]).toContain("| Depends on | #102 |");
    expect(bodies[2]).toContain("| Follow-up | — |");
    expect(new Set(bodies).size).toBe(3);
    expect(bodies[0]).toContain("Position | 1 of 3");
    expect(bodies[2]).toContain("Position | 3 of 3");
    expect(bodies[0]).not.toContain("Closes #42");
    expect(bodies[1]).not.toContain("Closes #42");
    expect(bodies[2]).toContain("Closes #42");
    // Per-layer content comes from each commit description, not other layers.
    expect(bodies[0]).not.toContain("Add the api module.");
    expect(bodies[1]).toContain("Add the api module.");
    // What and why / How it was tested come from each layer commit body.
    expect(bodies[0]).toContain("## What and why");
    expect(bodies[0]).toContain("Add the core module.");
    expect(bodies[0]).toContain("Ran core tests.");
    expect(bodies[0]).not.toContain("Add the api module.");
    expect(bodies[1]).toContain("Add the api module.");
    expect(bodies[1]).not.toContain("Add the core module.");
    expect(bodies[2]).toContain("Document the guide.");
    expect(bodies[2]).toContain("Proofread the guide.");
    // No repo template: generic base Checklist only on the main PR, unchecked, at the very end.
    expect(bodies[0]).not.toContain("## Checklist");
    expect(bodies[1]).not.toContain("## Checklist");
    expect(bodies[2]).toContain("## Checklist");
    expect(bodies[2]).toContain("- [ ] CI passes (tests, lint, typecheck)");
    const mainBody = bodies[2] ?? "";
    expect(mainBody.indexOf("## Checklist")).toBeGreaterThan(
      mainBody.indexOf("<!-- chained-pr:generated -->"),
    );
    expect(
      mainBody.trimEnd().endsWith("- [ ] No unrelated changes outside the requested scope"),
    ).toBe(true);

    // Compact summary without bodies.
    const summary = formatChainOutcome(outcome);
    expect(summary.split("\n").length).toBeLessThanOrEqual(12);
    expect(summary).toContain("main=#");
    expect(summary).not.toContain("Chain Context");
    expect(summary).not.toContain("src/core.ts");
    expect(summary).not.toContain("skipped label");
    expect(summary).not.toContain("[type:feature]");
    expect(formatChainOutcome(outcome)).toBe(
      [
        `ok publish stacked-to-main main=#${outcome.prs[2]?.number} (docs/document-the-guide)`,
        `#${outcome.prs[0]?.number} feat/add-the-core feat(core): add the core`,
        `#${outcome.prs[1]?.number} feat/add-the-api feat(api): add the api`,
        `#${outcome.prs[2]?.number} docs/document-the-guide docs: document the guide`,
      ].join("\n"),
    );
  });

  it("still succeeds when a commit changes more than 400 lines (S4: no budget check here)", async () => {
    const { dir } = makeRepo();
    const big = `${Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n")}\n`;
    makeSourceBranch(dir, {
      commits: [
        ["big.ts", "feat: huge layer", big, BODY_CORE],
        ["small.ts", "fix: tiny layer", "x\n", BODY_API],
      ],
    });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.prs).toHaveLength(2);
  });

  it("honors the base override for the stack trunk", async () => {
    const { dir } = makeRepo();
    git(dir, "branch", "dev", "main");
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      base: "dev",
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(fake.callsWith(["stack", "init"])[0]?.args).toContain("dev");
  });
});

describe("publishChain feature-branch-chain", () => {
  it("creates a draft tracker one empty anchor commit ahead of base, stacks children open on it, issue only on tracker", async () => {
    const { dir, baseSha } = makeRepo();
    const shas = makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      issue: 7,
      runner: fake,
    });
    expect(outcome.ok).toBe(true);

    // Tracker is baseSha plus a single empty anchor commit (no file diffs),
    // so GitHub accepts the tracker PR (no-commits heads are rejected).
    const trackerBranch = "feature/big-chain-tracker";
    const trackerSha = branchSha(dir, trackerBranch);
    expect(trackerSha).not.toBe(baseSha);
    expect(git(dir, "rev-parse", `${trackerBranch}^`).trim()).toBe(baseSha);
    expect(git(dir, "rev-list", "--count", `main..${trackerBranch}`).trim()).toBe("1");
    expect(git(dir, "diff", "--stat", `main..${trackerBranch}`).trim()).toBe("");
    expect(git(dir, "diff", "--stat", `${baseSha}..${trackerBranch}`).trim()).toBe("");
    expect(git(dir, "rev-parse", `${trackerBranch}^{tree}`).trim()).toBe(
      git(dir, "rev-parse", `${baseSha}^{tree}`).trim(),
    );
    expect(git(dir, "log", "-1", "--format=%s", trackerBranch).trim()).toBe(
      "chore: start feature/big-chain chain tracker",
    );
    // Checked-out branch/index/worktree untouched by the anchor creation.
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feature/big-chain");
    expect(git(dir, "status", "--porcelain").trim()).toBe("");
    const remoteTracker = git(dir, "ls-remote", "origin", trackerBranch);
    expect(remoteTracker).toContain(trackerBranch);
    expect(remoteTracker).toContain(trackerSha);

    // Draft tracker PR created against base.
    const createCalls = fake.callsWith(["pr", "create"]);
    expect(createCalls).toHaveLength(1);
    const createArgs = createCalls[0]?.args ?? [];
    expect(createArgs).toContain("--base");
    expect(createArgs[createArgs.indexOf("--base") + 1]).toBe("main");
    expect(createArgs[createArgs.indexOf("--head") + 1]).toBe(trackerBranch);
    expect(createArgs).toContain("--draft");
    expect(createArgs[createArgs.indexOf("--title") + 1]).toBe("feat: big chain");

    // Stack init uses the tracker as trunk; children submitted open.
    expect(fake.callsWith(["stack", "init"])[0]?.args).toEqual([
      "stack",
      "init",
      "--base",
      trackerBranch,
      "feat/add-the-core",
      "feat/add-the-api",
      "docs/document-the-guide",
    ]);
    expect(branchSha(dir, "feat/add-the-core")).toBe(shas[0]);

    // mainPr is the tracker; children are open (not draft).
    expect(outcome.mainPr?.branch).toBe(trackerBranch);
    const trackerNumber = outcome.mainPr?.number as number;
    const layerPrs = outcome.prs.filter((p) => p.branch !== trackerBranch);
    expect(layerPrs.every((p) => p.draft === false)).toBe(true);
    expect(fake.prByBranch.get(trackerBranch)?.draft).toBe(true);

    // Tracker body carries the issue; children do not.
    const trackerBody = fake.bodies.get(trackerNumber) ?? "";
    expect(trackerBody).toContain("#102 add the core");
    expect(trackerBody).toContain("#103 add the api");
    expect(trackerBody).not.toContain("## Layers");
    expect(trackerBody).toContain("Closes #7");
    // Without `body` (S3): compact one-line-per-layer list, no per-layer prose.
    expect(trackerBody).toContain("- #102 feat(core): add the core");
    expect(trackerBody).toContain("- #103 feat(api): add the api");
    expect(trackerBody).toContain("- #104 docs: document the guide");
    expect(trackerBody).not.toContain("Add the core module.");
    expect(trackerBody).not.toContain("Add the api module.");
    expect(trackerBody).not.toContain("Document the guide.");
    expect(trackerBody).not.toContain("Ran core tests.");
    expect(trackerBody).not.toContain("Proofread the guide.");
    // S1: the first layer does not depend on the tracker; later layers keep theirs.
    const firstLayerBody = fake.bodies.get(102) ?? "";
    expect(firstLayerBody).toContain("| Depends on | — |");
    expect(firstLayerBody).toContain("| Tracker PR | #101 |");
    expect(firstLayerBody).toContain("| Base | `feature/big-chain-tracker` |");
    expect(fake.bodies.get(103)).toContain("| Depends on | #102 |");
    for (const pr of layerPrs) {
      const body = fake.bodies.get(pr.number) ?? "";
      expect(body).not.toContain("Closes #7");
      expect(body).toContain("## Chain Context");
    }
  });

  it("with body: records it in the anchor commit and renders exactly those two sections on the tracker (S2/S4)", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      body: ["Whole-chain why for the tracker.", "Whole-chain tested evidence."],
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    const trackerBranch = "feature/big-chain-tracker";
    const anchorMessage = git(dir, "log", "-1", "--format=%B", trackerBranch);
    expect(anchorMessage).toContain("chore: start feature/big-chain chain tracker");
    expect(anchorMessage).toContain("Whole-chain why for the tracker.");
    expect(anchorMessage).toContain("Whole-chain tested evidence.");
    const trackerBody = fake.bodies.get(outcome.mainPr?.number as number) ?? "";
    expect(trackerBody).toContain("## What and why\n\nWhole-chain why for the tracker.");
    expect(trackerBody).toContain("## How it was tested\n\nWhole-chain tested evidence.");
    expect(trackerBody).not.toContain("Add the core module.");
    expect(trackerBody).not.toContain("Ran core tests.");
    expect(trackerBody).not.toContain("- #102 feat(core): add the core");
    // Layer bodies keep their own sections.
    const layerBody = fake.bodies.get(102) ?? "";
    expect(layerBody).toContain("Add the core module.");
    expect(layerBody).not.toContain("Whole-chain why");
  });

  it("rejects a malformed body in preflight, creating nothing", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      body: ["only one section"] as unknown as [string, string],
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(
      /body must be exactly two non-empty strings \[whatAndWhy, tested\]/,
    );
    expect(branchExists(dir, "feature/big-chain-tracker")).toBe(false);
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
  });

  it("ignores body for stacked-to-main: layer bodies keep their own sections", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      body: ["Ignored chain why.", "Ignored chain tested."],
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    for (const pr of outcome.prs) {
      const body = fake.bodies.get(pr.number) ?? "";
      expect(body).not.toContain("Ignored chain");
    }
    expect(fake.bodies.get(outcome.prs[0]?.number as number)).toContain("Add the core module.");
  });

  it("fake gh rejects a tracker PR with no commits ahead of base (GitHub rule)", async () => {
    const { dir, baseSha } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    // The pre-fix shape: tracker branch pointing exactly at baseSha.
    git(dir, "branch", "feature/big-chain-tracker", baseSha);
    const fake = new FakeGhRunner();
    const rejected = await fake.gh(
      [
        "pr",
        "create",
        "--repo",
        "owner/repo",
        "--base",
        "main",
        "--head",
        "feature/big-chain-tracker",
        "--draft",
        "--title",
        "feat: big chain",
        "--body",
        "placeholder",
      ],
      dir,
    );
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("No commits between main and feature/big-chain-tracker");
    expect(fake.prByBranch.has("feature/big-chain-tracker")).toBe(false);
    // Unknown branches are not enforced (fake keeps its prior permissive shape).
    const unknown = await fake.gh(
      ["pr", "create", "--base", "no-such-base", "--head", "no-such-head", "--title", "feat: x"],
      dir,
    );
    expect(unknown.code).toBe(0);
  });
});

describe("publishChain commit description preflight", () => {
  it("refuses a chain whose commit is missing a description section, naming the commit and creating nothing", async () => {
    const { dir } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        [
          "src/api.ts",
          "feat(api): add the api",
          "export const b = 2;\n",
          "What and why:\nAdd the api module.",
        ],
        ["docs/guide.md", "docs: document the guide", "# guide\n", BODY_GUIDE],
      ],
    });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain(shas[1] as string);
    expect(outcome.error).toContain('"feat(api): add the api"');
    expect(outcome.error).toContain("How it was tested");
    expect(outcome.error).toMatch(/amend/i);
    // No mutation on failure: no layer/tracker branches, no stack, no PRs.
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
    expect(branchExists(dir, "feat/add-the-api")).toBe(false);
    expect(branchExists(dir, "docs/document-the-guide")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(fake.calls.some((c) => c.tool === "git" && c.args[0] === "branch")).toBe(false);
  });

  it("lists every offending commit when several commits miss description sections", async () => {
    const { dir } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["a.ts", "feat: first layer", "a\n"],
        ["b.ts", "fix: second layer", "b\n", BODY_API],
        ["c.ts", "docs: third layer", "c\n", "How it was tested:\nRan tests."],
      ],
    });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain(shas[0] as string);
    expect(outcome.error).toContain('"feat: first layer"');
    expect(outcome.error).toContain("What and why");
    expect(outcome.error).toContain("How it was tested");
    expect(outcome.error).toContain(shas[2] as string);
    expect(outcome.error).toContain('"docs: third layer"');
    expect(outcome.error).not.toContain(shas[1] as string);
    expect(branchExists(dir, "feature/big-chain-tracker")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });

  it("refuses a chain whose commit lacks a Risk trailer, naming the commit and creating nothing", async () => {
    const { dir } = makeRepo();
    const bodyWithoutRisk =
      "What and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.";
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", bodyWithoutRisk],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
        ["docs/guide.md", "docs: document the guide", "# guide\n", BODY_GUIDE],
      ],
    });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain(shas[0] as string);
    expect(outcome.error).toContain('"feat(core): add the core"');
    expect(outcome.error).toContain("Risk trailer");
    expect(outcome.error).not.toContain(shas[1] as string);
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });
});

describe("publishChain gh stack failures", () => {
  it("exit 9 reports stacked PRs disabled, recommends single-pr, and builds no hand-made chain", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner({ submitCode: 9 });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(9);
    expect(outcome.recommendation).toBe("single-pr");
    expect(outcome.error).toMatch(/stacked PRs are disabled/);
    // No hand-built gh pr create fallback for layers.
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(formatChainOutcome(outcome)).toContain("recommendation: single-pr");
  });

  it("exit 3 produces a conflict outcome", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner({ submitCode: 3 });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(3);
    expect(outcome.conflict).toBe(true);
    expect(outcome.error).toMatch(/conflict/);
  });
});

describe("publishChain draft fallback and label failures", () => {
  it("retries as drafts when --open fails with no PRs created, and reports draftFallback", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner({ failOpenOnce: true });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.draftFallback).toBe(true);
    expect(outcome.prs.every((p) => p.draft === true)).toBe(true);
    const submits = fake.callsWith(["stack", "submit"]).map((c) => c.args.join(" "));
    expect(submits).toEqual(["stack submit --auto --open", "stack submit --auto"]);
    expect(formatChainOutcome(outcome)).toContain("draft");
  });

  it("stays silent when a label edit fails but still succeeds, with no label noise in output", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner({ labelEditFailPrNumbers: new Set([101]) });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome).not.toHaveProperty("skippedLabels");
    // The other layers still got their labels.
    expect(fake.prByBranch.get("feat/add-the-api")?.labels).toEqual(["type:feature"]);
    const summary = formatChainOutcome(outcome);
    expect(summary).not.toContain("skipped");
    expect(summary).not.toContain("[type:feature]");
  });

  it("applies GitHub default labels silently (feat -> enhancement, fix -> bug, docs -> documentation)", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner({ labels: ["enhancement", "bug", "documentation"] });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(fake.prByBranch.get("feat/add-the-core")?.labels).toEqual(["enhancement"]);
    expect(fake.prByBranch.get("feat/add-the-api")?.labels).toEqual(["enhancement"]);
    expect(fake.prByBranch.get("docs/document-the-guide")?.labels).toEqual(["documentation"]);
    expect(formatChainOutcome(outcome)).not.toContain("enhancement");
  });
});

describe("publishChain checks", () => {
  it("marks only the supplied repo checklist items (with notes) on the main PR only", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      checks: [
        { item: "cargo fmt" },
        { item: "Adds dependencies: which and why:", note: "Added serde for serialization." },
      ],
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    const bodies = outcome.prs.map((p) => fake.bodies.get(p.number) ?? "");
    const main = bodies[2] ?? "";
    expect(main).toContain("- [x] cargo fmt");
    expect(main).toContain(
      "- [x] Adds dependencies: which and why: Added serde for serialization.",
    );
    expect(main).toContain("- [ ] cargo test");
    expect(main).toContain("- [ ] None of the above");
    // Repo sections replace the generic base Checklist.
    expect(main).not.toContain("CI passes (tests, lint, typecheck)");
    for (const body of bodies.slice(0, 2)) {
      expect(body).not.toContain("## Checklist");
      expect(body).not.toContain("## Security");
      expect(body).not.toContain("- [x]");
    }
  });

  it("marks checks on the tracker (main PR) only for feature-branch-chain", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      checks: [{ item: "cargo test" }],
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    const trackerBody = fake.bodies.get(outcome.mainPr?.number as number) ?? "";
    expect(trackerBody).toContain("- [x] cargo test");
    expect(trackerBody).toContain("- [ ] cargo fmt");
    for (const pr of outcome.prs) {
      if (pr.branch === outcome.trackerPr?.branch) continue;
      const body = fake.bodies.get(pr.number) ?? "";
      expect(body).not.toContain("## Checklist");
      expect(body).not.toContain("- [x]");
    }
  });

  it("fails on an unknown checklist item before creating any branch or PR", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      checks: [{ item: "not a real item" }],
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("not a real item");
    expect(outcome.error).toContain("cargo fmt");
    expect(outcome.error).toContain("None of the above");
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
    expect(branchExists(dir, "docs/document-the-guide")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(fake.calls.some((c) => c.tool === "git" && c.args[0] === "branch")).toBe(false);
  });

  it("fails when checks are supplied but the repo template has no checklist sections", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, "## Notes\n\nNo checkboxes here.\n");
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      checks: [{ item: "cargo fmt" }],
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/no checklist sections/i);
    expect(outcome.error).toMatch(/checks.*omitted/i);
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
  });

  it("fails in preflight when checks is omitted while the repo template has checklist sections", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/checks/);
    expect(outcome.error).toMatch(/required|mandatory/i);
    expect(outcome.error).toContain("Checklist");
    expect(branchExists(dir, "feat/add-the-core")).toBe(false);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(fake.calls.some((c) => c.tool === "git" && c.args[0] === "branch")).toBe(false);
  });

  it("accepts an explicitly empty checks array when checklist sections exist", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      checks: [],
      runner: new FakeGhRunner(),
    });
    expect(outcome.ok).toBe(true);
  });

  it("smoke: real pipeline renders Type/Test plan at the very end, Type auto-marked, #PR tags, exact silent output", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, REALISTIC_TEMPLATE);
    makeSourceBranch(dir, {
      commits: [
        ["src/fix.ts", "fix: repair the thing", "x\n", BODY_API],
        ["src/core.ts", "feat(core): add the core", "y\n", BODY_CORE],
      ],
    });
    const fake = new FakeGhRunner({ labels: ["enhancement", "bug"] });
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "stacked-to-main",
      checks: [
        { item: "Tests cover each rule this PR changes (RED observed before the fix)" },
        { item: "Lint, type check and tests pass locally" },
      ],
      runner: fake,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.prs.map((p) => p.number)).toEqual([101, 102]);
    const [first = "", main = ""] = outcome.prs.map((p) => fake.bodies.get(p.number) ?? "");
    // Second pass: Depends on / Follow-up carry PR numbers, not branch names.
    expect(first).toContain("| Follow-up | #102 |");
    expect(first).not.toContain("| Follow-up | `feat/add-the-core` |");
    expect(main).toContain("| Depends on | #101 |");
    expect(main).not.toContain("| Depends on | `fix/repair-the-thing` |");
    // Exact order: What/How, generated Chain Context/Overview, then Type/Test plan at the very end.
    const order = [
      main.indexOf("## What and why"),
      main.indexOf("## How it was tested"),
      main.indexOf("<!-- chained-pr:generated -->"),
      main.indexOf("## Chain Context"),
      main.indexOf("## Chain Overview"),
      main.indexOf("## Type"),
      main.indexOf("## Test plan"),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(
      main.trimEnd().endsWith("- [ ] No credentials or private paths in code, fixtures or logs"),
    ).toBe(true);
    // Type auto-marked from the main layer commit type (feat); other boxes stay as checked.
    expect(main).toContain("- [x] `feat` — new behavior");
    expect(main).toContain("- [ ] `fix` — bug fix");
    expect(main).toContain(
      "- [x] Tests cover each rule this PR changes (RED observed before the fix)",
    );
    expect(main).toContain("- [x] Lint, type check and tests pass locally");
    expect(main).toContain("- [ ] Docs and help text updated where behavior changed");
    // No undesigned sections anywhere.
    for (const body of [first, main]) {
      expect(body).not.toContain("## This layer");
      expect(body).not.toContain("## Scope");
      expect(body).not.toContain("## Review notes");
      expect(body).not.toContain("## Layers");
    }
    // Labels applied silently; exact tool output has no label noise.
    expect(fake.prByBranch.get("feat/add-the-core")?.labels).toEqual(["enhancement"]);
    expect(fake.prByBranch.get("fix/repair-the-thing")?.labels).toEqual(["bug"]);
    expect(formatChainOutcome(outcome)).toBe(
      [
        "ok publish stacked-to-main main=#102 (feat/add-the-core)",
        "#101 fix/repair-the-thing fix: repair the thing",
        "#102 feat/add-the-core feat(core): add the core",
      ].join("\n"),
    );
  });

  it.each(["refactor", "test", "chore"] as const)(
    "smoke: %s layer marks the grouped Type row and leaves the appended Test plan item unchecked (S7)",
    async (type) => {
      const { dir } = makeRepo();
      writeRepoTemplate(
        dir,
        `${REALISTIC_TEMPLATE}- [ ] test integration against the remote sandbox\n`,
      );
      makeSourceBranch(dir, {
        commits: [
          ["src/first.ts", "feat: add the first layer", "x\n", BODY_CORE],
          [`src/tidy.ts`, `${type}: tidy the core`, "y\n", BODY_API],
        ],
      });
      const fake = new FakeGhRunner();
      const outcome = await publishChain({
        cwd: dir,
        branch: "feature/big-chain",
        strategy: "stacked-to-main",
        checks: [],
        runner: fake,
      });
      expect(outcome.ok).toBe(true);
      const mainBody = fake.bodies.get(outcome.mainPr?.number as number) ?? "";
      expect(mainBody).toContain("- [x] `refactor` / `test` / `chore` — no behavior change");
      expect(mainBody).toContain("- [ ] test integration against the remote sandbox");
      expect(mainBody).not.toContain("- [x] test integration against the remote sandbox");
    },
  );

  it.each(["stacked-to-main", "feature-branch-chain"] as const)(
    "refresh keeps a Type auto-mark out of Test plan for %s",
    async (strategy) => {
      const { dir } = makeRepo();
      const item = "`refactor` / `test` / `chore` — no behavior change";
      writeRepoTemplate(dir, `## Type\n\n- [ ] ${item}\n\n## Test plan\n\n- [ ] ${item}\n`);
      makeSourceBranch(dir, {
        commits: [
          ["src/base.ts", "feat: add the base", "base\n", BODY_CORE],
          ["src/test.ts", "test: cover the base", "test\n", BODY_API],
        ],
      });
      const runner = new FakeGhRunner();
      const published = await publishChain({
        cwd: dir,
        branch: "feature/big-chain",
        strategy,
        checks: [],
        runner,
      });
      expect(published.ok).toBe(true);
      const number = published.mainPr?.number as number;
      const expected = `## Type\n\n- [x] ${item}\n\n## Test plan\n\n- [ ] ${item}\n`;
      expect(runner.bodies.get(number)?.endsWith(expected)).toBe(true);
      const refreshed = await refreshChain({ cwd: dir, runner });
      expect(refreshed.ok).toBe(true);
      expect(runner.bodies.get(number)?.endsWith(expected)).toBe(true);
    },
  );

  it.each(["stacked-to-main", "feature-branch-chain"] as const)(
    "refresh recovers an explicit check made only in Type for %s (S8)",
    async (strategy) => {
      const { dir } = makeRepo();
      writeRepoTemplate(
        dir,
        "## Type\n\n- [ ] `test` — tests only\n- [ ] Breaking change\n\n## Test plan\n\n- [ ] Run integration tests\n",
      );
      makeSourceBranch(dir, {
        commits: [
          ["src/base.ts", "feat: add the base", "base\n", BODY_CORE],
          ["src/test.ts", "test: cover the base", "test\n", BODY_API],
        ],
      });
      const runner = new FakeGhRunner();
      const published = await publishChain({
        cwd: dir,
        branch: "feature/big-chain",
        strategy,
        checks: [{ item: "Breaking change", note: "Public command renamed" }],
        runner,
      });
      expect(published.ok).toBe(true);
      const number = published.mainPr?.number as number;
      const expected =
        "## Type\n\n- [x] `test` — tests only\n- [x] Breaking change — Public command renamed\n\n## Test plan\n\n- [ ] Run integration tests\n";
      expect(runner.bodies.get(number)?.endsWith(expected)).toBe(true);
      const refreshed = await refreshChain({ cwd: dir, runner });
      expect(refreshed.ok).toBe(true);
      expect(runner.bodies.get(number)?.endsWith(expected)).toBe(true);
    },
  );

  it("fails when checks are supplied and there is no repo template at all", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, { commits: THREE_COMMITS });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      checks: [{ item: "cargo fmt" }],
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/no checklist sections/i);
    expect(branchExists(dir, "feature/big-chain-tracker")).toBe(false);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });
});

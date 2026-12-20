import { afterEach, describe, expect, it } from "vitest";
import { refreshChain } from "../../../lib/chained-pr/publish.ts";
import {
  branchSha,
  cleanupTempDirs,
  FakeGhRunner,
  type FakePr,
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

## Test plan

- [ ] Tests cover each rule this PR changes (RED observed before the fix)
- [ ] Lint, type check and tests pass locally
`;

const BODY_CORE =
  "What and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium";
const BODY_API =
  "What and why:\nAdd the api module.\n\nHow it was tested:\nRan api tests.\n\nRisk: medium";

function presetPr(number: number, branch: string, body: string, base = "main"): FakePr {
  return { number, branch, base, title: branch, draft: false, body, labels: [] };
}

describe("refreshChain", () => {
  it("regenerates every layer body with fresh stats and preserves the issue link on the main PR only", async () => {
    const { dir, baseSha } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n"],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n"],
      ],
    });
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);

    const staleBody = (extra: string) =>
      `# old body\n\n| Chain | \`feature/big-chain\` |\n${extra}\nSTALE`;
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "main",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 201 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 202 },
        ],
      },
      [
        presetPr(201, "feat/add-the-core", staleBody("")),
        presetPr(202, "feat/add-the-api", staleBody("Closes #9")),
      ],
    );

    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    expect(outcome.action).toBe("refresh");
    expect(outcome.strategy).toBe("stacked-to-main");
    expect(outcome.mainPr).toEqual({ number: 202, branch: "feat/add-the-api" });
    expect(outcome.prs.map((p) => p.number)).toEqual([201, 202]);

    const body1 = fake.bodies.get(201) ?? "";
    const body2 = fake.bodies.get(202) ?? "";
    expect(body1).not.toContain("STALE");
    expect(body2).not.toContain("STALE");
    expect(body1).toContain("## Chain Context");
    expect(body1).toContain("| Follow-up | #202 |");
    expect(body2).toContain("| Depends on | #201 |");
    expect(body1).not.toContain("## This layer");
    expect(body1).not.toContain("## Scope");
    expect(body1).not.toContain("## Review notes");
    // Issue link preserved from the old main body, main PR only.
    expect(body1).not.toContain("Closes #9");
    expect(body2).toContain("Closes #9");
  });

  it("refreshes the tracker body too for a feature-branch-chain", async () => {
    const { dir, baseSha } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n"],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n"],
      ],
    });
    git(dir, "branch", "feature/big-chain-tracker", baseSha);
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);

    const trackerBody =
      "| Chain | `feature/big-chain` |\n| Base | `main` |\nCloses #5\nSTALE-TRACKER";
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "feature/big-chain-tracker",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 301 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 302 },
        ],
      },
      [
        presetPr(301, "feat/add-the-core", "old layer body"),
        presetPr(302, "feat/add-the-api", "old layer body"),
        presetPr(300, "feature/big-chain-tracker", trackerBody, "main"),
      ],
    );
    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    expect(outcome.strategy).toBe("feature-branch-chain");
    expect(outcome.mainPr).toEqual({ number: 300, branch: "feature/big-chain-tracker" });

    const newTrackerBody = fake.bodies.get(300) ?? "";
    expect(newTrackerBody).not.toContain("STALE-TRACKER");
    expect(newTrackerBody).toContain("Closes #5");
    expect(newTrackerBody).toContain("#301 add the core");
    expect(newTrackerBody).toContain("#302 add the api");
    // Children regenerated without the issue link.
    expect(fake.bodies.get(301)).not.toContain("Closes #5");
    expect(fake.bodies.get(302)).not.toContain("Closes #5");
    expect(fake.bodies.get(301)).toContain("| Follow-up | #302 |");
    expect(fake.bodies.get(302)).toContain("| Depends on | #301 |");
    expect(newTrackerBody).not.toContain("## Layers");
  });

  it("re-renders the tracker body from the chain body recorded in the anchor commit (S4)", async () => {
    const { dir, baseSha } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    // Tracker branch tip is the empty anchor commit carrying the chain body.
    const tree = git(dir, "rev-parse", `${baseSha}^{tree}`).trim();
    const anchorMessage = [
      "chore: start feature/big-chain chain tracker",
      "",
      "<!-- chained-pr:chain-body -->",
      "What and why:",
      "Recorded whole-chain why.",
      "",
      "How it was tested:",
      "Recorded whole-chain tested.",
      "<!-- /chained-pr:chain-body -->",
    ].join("\n");
    const anchorSha = git(dir, "commit-tree", tree, "-p", baseSha, "-m", anchorMessage).trim();
    git(dir, "branch", "feature/big-chain-tracker", anchorSha);
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);
    const trackerBody = [
      "| Chain | `feature/big-chain` |",
      "| Base | `main` |",
      "Closes #5",
      "- [x] cargo test",
    ].join("\n");
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "feature/big-chain-tracker",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 301 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 302 },
        ],
      },
      [
        presetPr(301, "feat/add-the-core", "old layer body"),
        presetPr(302, "feat/add-the-api", "old layer body"),
        presetPr(300, "feature/big-chain-tracker", trackerBody, "main"),
      ],
    );
    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    const newTrackerBody = fake.bodies.get(300) ?? "";
    expect(newTrackerBody).toContain("## What and why\n\nRecorded whole-chain why.");
    expect(newTrackerBody).toContain("## How it was tested\n\nRecorded whole-chain tested.");
    expect(newTrackerBody).not.toContain("Add the core module.");
    expect(newTrackerBody).not.toContain("- #301 feat(core): add the core");
    // Existing recovery still applies: issue and marked checks survive.
    expect(newTrackerBody).toContain("Closes #5");
    expect(newTrackerBody).toContain("- [x] cargo test");
    // S1 on refresh too: first layer depends on nothing.
    expect(fake.bodies.get(301)).toContain("| Depends on | — |");
    expect(fake.bodies.get(301)).toContain("| Tracker PR | #300 |");
  });

  it("errors clearly when the requested branch is not in the active stack, without switching branches", async () => {
    const { dir, baseSha } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n"],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n"],
      ],
    });
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "main",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 201 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 202 },
        ],
      },
      [presetPr(201, "feat/add-the-core", "x"), presetPr(202, "feat/add-the-api", "Closes #9")],
    );

    const before = git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
    const outcome = await refreshChain({ cwd: dir, branch: "feat/not-in-stack", runner: fake });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/not-in-stack/);
    expect(outcome.error).toMatch(/run refresh from that branch/);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(before);
    // No body edits were attempted.
    expect(fake.callsWith(["pr", "edit"])).toHaveLength(0);
  });

  it("preserves marked checklist items (with notes) from the existing main PR body and re-renders commit bodies", async () => {
    const { dir, baseSha } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);
    const mainBody = [
      "| Chain | `feature/big-chain` |",
      "Closes #9",
      "- [x] cargo fmt",
      "- [x] Adds dependencies: which and why: Added serde for serialization.",
      "- [ ] cargo test",
    ].join("\n");
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "main",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 201 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 202 },
        ],
      },
      [
        presetPr(201, "feat/add-the-core", "old layer body"),
        presetPr(202, "feat/add-the-api", mainBody),
      ],
    );
    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    const body1 = fake.bodies.get(201) ?? "";
    const body2 = fake.bodies.get(202) ?? "";
    // Marked items and notes survive on the main PR only.
    expect(body2).toContain("- [x] cargo fmt");
    expect(body2).toContain(
      "- [x] Adds dependencies: which and why: Added serde for serialization.",
    );
    expect(body2).toContain("- [ ] cargo test");
    expect(body2).toContain("- [ ] None of the above");
    expect(body1).not.toContain("## Checklist");
    expect(body1).not.toContain("- [x]");
    // What and why / How it was tested re-render from each branch head commit body.
    expect(body1).toContain("Add the core module.");
    expect(body1).toContain("Ran core tests.");
    expect(body1).not.toContain("Add the api module.");
    expect(body2).toContain("Add the api module.");
    expect(body2).toContain("Ran api tests.");
  });

  it("preserves marked checklist items (with notes) on the tracker body for a feature-branch-chain", async () => {
    const { dir, baseSha } = makeRepo();
    writeRepoTemplate(dir, REPO_TEMPLATE);
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    git(dir, "branch", "feature/big-chain-tracker", baseSha);
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);
    const trackerBody = [
      "| Chain | `feature/big-chain` |",
      "| Base | `main` |",
      "Closes #5",
      "- [x] cargo test",
      "- [x] Adds dependencies: which and why: Added serde for serialization.",
    ].join("\n");
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "feature/big-chain-tracker",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 301 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 302 },
        ],
      },
      [
        presetPr(301, "feat/add-the-core", "old layer body"),
        presetPr(302, "feat/add-the-api", "old layer body"),
        presetPr(300, "feature/big-chain-tracker", trackerBody, "main"),
      ],
    );
    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    const newTrackerBody = fake.bodies.get(300) ?? "";
    expect(newTrackerBody).toContain("- [x] cargo test");
    expect(newTrackerBody).toContain(
      "- [x] Adds dependencies: which and why: Added serde for serialization.",
    );
    expect(newTrackerBody).toContain("- [ ] cargo fmt");
    // Body-less tracker (S3/S4): compact fallback, no per-layer prose.
    expect(newTrackerBody).toContain("- #301 feat(core): add the core");
    expect(newTrackerBody).toContain("- #302 feat(api): add the api");
    expect(newTrackerBody).not.toContain("Add the core module.");
    expect(newTrackerBody).not.toContain("Ran api tests.");
    expect(fake.bodies.get(301)).not.toContain("- [x]");
    expect(fake.bodies.get(302)).not.toContain("- [x]");
  });

  it("smoke: refresh renders Type/Test plan at the very end, marks Type from the layer type, #PR tags from stack view", async () => {
    const { dir, baseSha } = makeRepo();
    writeRepoTemplate(dir, REALISTIC_TEMPLATE);
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "fix: repair the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    git(dir, "branch", "fix/repair-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);
    // Old buggy body: checklists before the generated block, Type unchecked, branch-name Depends on.
    const oldMain = [
      "| Chain | `feature/big-chain` |",
      "Closes #9",
      "## Type",
      "- [ ] `feat` — new behavior",
      "## Test plan",
      "- [x] Lint, type check and tests pass locally",
      "<!-- chained-pr:generated -->",
      "| Depends on | `fix/repair-the-core` |",
      "## This layer",
      "STALE",
    ].join("\n");
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "main",
        branches: [
          { name: "fix/repair-the-core", head: shas[0], base: baseSha, prNumber: 201 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 202 },
        ],
      },
      [
        presetPr(201, "fix/repair-the-core", "old layer body"),
        presetPr(202, "feat/add-the-api", oldMain),
      ],
    );
    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    const body2 = fake.bodies.get(202) ?? "";
    expect(body2).not.toContain("STALE");
    expect(body2).not.toContain("## This layer");
    expect(body2).not.toContain("## Scope");
    expect(body2).not.toContain("## Review notes");
    expect(body2).toContain("| Depends on | #201 |");
    expect(body2).not.toContain("| Depends on | `fix/repair-the-core` |");
    expect(body2).toContain("- [x] `feat` — new behavior");
    expect(body2).toContain("- [ ] `fix` — bug fix");
    expect(body2).toContain("- [x] Lint, type check and tests pass locally");
    expect(body2.indexOf("<!-- chained-pr:generated -->")).toBeLessThan(body2.indexOf("## Type"));
    expect(body2.indexOf("## Type")).toBeLessThan(body2.indexOf("## Test plan"));
    expect(body2.trimEnd().endsWith("- [x] Lint, type check and tests pass locally")).toBe(true);
    expect(fake.bodies.get(201)).toContain("| Follow-up | #202 |");
  });

  it("keeps layer branch tips unchanged (refresh never rewrites history)", async () => {
    const { dir, baseSha } = makeRepo();
    const shas = makeSourceBranch(dir, {
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n"],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n"],
      ],
    });
    git(dir, "branch", "feat/add-the-core", shas[0] as string);
    git(dir, "branch", "feat/add-the-api", shas[1] as string);
    const fake = new FakeGhRunner(
      {},
      {
        trunk: "main",
        branches: [
          { name: "feat/add-the-core", head: shas[0], base: baseSha, prNumber: 201 },
          { name: "feat/add-the-api", head: shas[1], base: shas[0], prNumber: 202 },
        ],
      },
      [presetPr(201, "feat/add-the-core", "x"), presetPr(202, "feat/add-the-api", "y")],
    );
    const outcome = await refreshChain({ cwd: dir, runner: fake });
    expect(outcome.ok).toBe(true);
    expect(branchSha(dir, "feat/add-the-core")).toBe(shas[0]);
    expect(branchSha(dir, "feat/add-the-api")).toBe(shas[1]);
  });
});

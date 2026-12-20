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
    expect(body1).toContain("src/core.ts");
    expect(body1).not.toContain("src/api.ts");
    expect(body2).toContain("src/api.ts");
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
    expect(newTrackerBody).toContain("feat/add-the-core");
    expect(newTrackerBody).toContain("feat/add-the-api");
    // Children regenerated without the issue link.
    expect(fake.bodies.get(301)).not.toContain("Closes #5");
    expect(fake.bodies.get(302)).not.toContain("Closes #5");
    expect(fake.bodies.get(301)).toContain("src/core.ts");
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
    // Aggregated What / How from every layer commit body.
    expect(newTrackerBody).toContain("Add the core module.");
    expect(newTrackerBody).toContain("Ran api tests.");
    expect(fake.bodies.get(301)).not.toContain("- [x]");
    expect(fake.bodies.get(302)).not.toContain("- [x]");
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

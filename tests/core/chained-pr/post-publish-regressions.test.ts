import { afterEach, describe, expect, it } from "vitest";
import { prPublishToolDefinition } from "../../../extensions/chained-pr.ts";
import { parseDescriptionSections, stripRiskTrailer } from "../../../lib/chained-pr/description.ts";
import { publishChain } from "../../../lib/chained-pr/publish.ts";
import {
  cleanupTempDirs,
  FakeGhRunner,
  makeRepo,
  makeSourceBranch,
  writeRepoTemplate,
} from "./helpers.ts";

afterEach(() => cleanupTempDirs());

const BODY_CORE =
  "What and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium";
const BODY_API =
  "What and why:\nAdd the api module.\n\nHow it was tested:\nRan api tests.\n\nRisk: medium";

describe("post-publish verifier regressions (pass 6)", () => {
  it("explicit body: null on build is rejected by the tool and mutates nothing", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, {
      branch: "feature/big-chain",
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      definition.execute(
        "c1",
        { branch: "feature/big-chain", strategy: "feature-branch-chain", body: null },
        undefined,
        undefined,
        { cwd: dir } as never,
      ),
    ).rejects.toThrow(/body must be exactly two non-empty strings/);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(fake.bodies.size).toBe(0);
  });

  it("explicit body: null is rejected by publishChain preflight like any malformed body", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, {
      branch: "feat/single-one",
      commits: [["src/one.ts", "feat(one): add the one", "export const one = 1;\n", BODY_CORE]],
    });
    const fake = new FakeGhRunner();
    const outcome = await publishChain({
      cwd: dir,
      branch: "feat/single-one",
      strategy: "stacked-to-main",
      body: null as never,
      runner: fake,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/body must be exactly two non-empty strings/);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });

  it("parseDescriptionSections keeps a trailing Command line after the Risk trailer is stripped", () => {
    const message =
      "feat(core): add the core\n\nWhat and why:\nWhy.\n\nHow it was tested:\nRan tests.\n\nCommand: npm test\n\nRisk: medium";
    const stripped = stripRiskTrailer(message);
    expect(stripped).not.toContain("Risk:");
    const parsed = parseDescriptionSections(stripped);
    expect(parsed.howItWasTested).toContain("Command: npm test");
  });

  it("a layer PR keeps its trailing Command line after the Risk strip", async () => {
    const { dir } = makeRepo();
    const withCommand = (why: string) =>
      `What and why:\n${why}\n\nHow it was tested:\nRan tests.\n\nCommand: npm test\n\nRisk: medium`;
    makeSourceBranch(dir, {
      branch: "feature/big-chain",
      commits: [
        [
          "src/core.ts",
          "feat(core): add the core",
          "export const a = 1;\n",
          withCommand("Core why."),
        ],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", withCommand("Api why.")],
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
    for (const pr of outcome.prs) {
      expect(fake.bodies.get(pr.number) ?? "").toContain("Command: npm test");
    }
  });

  it("supplied prose imitating generated metadata stays prose on the published tracker", async () => {
    const { dir } = makeRepo();
    writeRepoTemplate(dir, "## Test plan\n\n- [ ] Unit tests\n");
    makeSourceBranch(dir, {
      branch: "feature/big-chain",
      commits: [
        ["src/core.ts", "feat(core): add the core", "export const a = 1;\n", BODY_CORE],
        ["src/api.ts", "feat(api): add the api", "export const b = 2;\n", BODY_API],
      ],
    });
    const imitation = [
      "## Linked Issue",
      "",
      "Refs #71",
      "",
      "## Checklist",
      "",
      "- [x] Unit tests",
      "",
      "| Field | Value |",
      "| Chain | `fake/chain` |",
      "| Base | `fakebase` |",
    ].join("\n");
    const fake = new FakeGhRunner();
    const published = await publishChain({
      cwd: dir,
      branch: "feature/big-chain",
      strategy: "feature-branch-chain",
      checks: [],
      body: [imitation, "Ran the tests."],
      runner: fake,
    });
    expect(published.ok).toBe(true);
    const tracker = published.mainPr?.number as number;
    const body = fake.bodies.get(tracker) ?? "";
    expect(body).not.toContain("Closes #71");
    expect(body).toContain("| Chain | `feature/big-chain` |");
    expect(body).toContain("| Base | `main` |");
    const checklistTail = body.slice(body.lastIndexOf("## Test plan"));
    expect(checklistTail).toContain("- [ ] Unit tests");
    expect(checklistTail).not.toContain("- [x] Unit tests");
  });
});

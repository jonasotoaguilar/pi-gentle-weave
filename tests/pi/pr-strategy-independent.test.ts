import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { prPublishToolDefinition } from "../../extensions/chained-pr.ts";
import {
  prStrategyModeFile,
  setGlobalPrStrategyMode,
  setPrStrategyMode,
} from "../../lib/chained-pr/pr-strategy-mode.ts";
import {
  cleanupTempDirs,
  FakeGhRunner,
  git,
  makeRepo,
  makeSourceBranch,
} from "../core/chained-pr/helpers.ts";

let previousGlobalFile: string | undefined;
let globalDir = "";

beforeEach(() => {
  previousGlobalFile = process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  globalDir = mkdtempSync(join(tmpdir(), "pr-strategy-independent-"));
  process.env.PI_WORKSPACES_PR_STRATEGY_FILE = join(globalDir, "global.json");
});

afterEach(() => {
  cleanupTempDirs();
  rmSync(globalDir, { recursive: true, force: true });
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  else process.env.PI_WORKSPACES_PR_STRATEGY_FILE = previousGlobalFile;
});
const branch = "feat/verifier";
const body = ["Unique whole why", "Unique whole tests"];
function repoWith(lines: number[], last = "c.ts") {
  const r = makeRepo();
  makeSourceBranch(r.dir, {
    branch,
    commits: lines.map((n, i) => [
      i === lines.length - 1 ? last : `${i}.ts`,
      `feat: layer ${i}`,
      "x\n".repeat(n),
      "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: medium",
    ]),
  });
  return r;
}
function invoke(fake: FakeGhRunner, cwd: string, params: Record<string, unknown> = {}) {
  return prPublishToolDefinition({ runner: fake, ghStackAvailable: false }).execute(
    "verify",
    { branch, checks: [], body, ...params },
    undefined,
    undefined,
    { cwd, hasUI: false } as never,
  );
}
function state(r: ReturnType<typeof makeRepo>) {
  return createHash("sha256")
    .update(git(r.dir, "show-ref"))
    .update(git(r.bareDir, "show-ref"))
    .update(readFileSync(join(r.dir, ".git/HEAD")))
    .update(readFileSync(join(r.dir, ".git/index")))
    .update(readFileSync(prStrategyModeFile(r.dir)!))
    .digest("hex");
}
function readonly(fake: FakeGhRunner) {
  expect(
    fake.calls.filter(
      (c) =>
        !(c.tool === "git"
          ? ["rev-parse", "rev-list", "diff"].includes(c.args[0]!)
          : c.args.slice(0, 2).join(" ") === "repo view"),
    ),
  ).toEqual([]);
}
it.each([[null], [0], [""]])(
  "rejects explicit malformed strategy %j before mutation",
  async (strategy) => {
    const r = repoWith([1]);
    setPrStrategyMode(r.dir, "single-pr");
    const fake = new FakeGhRunner();
    const before = state(r);
    const result = await invoke(fake, r.dir, { strategy }).then(
      (v) => ({ details: v.details, remotePrs: fake.prs.size }),
      (e) => e.message,
    );
    console.log("explicit", JSON.stringify(strategy), JSON.stringify(result));
    expect.soft(state(r)).toBe(before);
    expect.soft(fake.prs.size).toBe(0);
    expect
      .soft(result)
      .toBe("pr_publish: pr_publish: strategy is required and must be a non-empty string");
  },
);
it("retains explicit error precedence for a missing body and a foreign workspace", async () => {
  const r = repoWith([1]);
  setPrStrategyMode(r.dir, "single-pr");
  const foreign = makeRepo();
  const fake = new FakeGhRunner();
  const before = state(r);
  const result = await invoke(fake, r.dir, {
    strategy: "single-pr",
    body: undefined,
    workspace: foreign.dir,
  }).catch((e) => e.message.replaceAll(r.dir, "<repo>").replaceAll(foreign.dir, "<foreign>"));
  console.log("precedence", result);
  expect(state(r)).toBe(before);
  readonly(fake);
  expect(result).toBe(
    "pr_publish: pr_publish: body is mandatory for single-pr: pass exactly two non-empty strings [whatAndWhy, tested]",
  );
});
it.each([
  { lines: [201, 200], last: "c.ts", strategy: "single-pr" },
  { lines: [200, 199, 1], last: "c.ts", strategy: "single-pr" },
  { lines: [200, 200, 100], last: "package-lock.json", strategy: "single-pr" },
  { lines: [200, 200, 1], last: "c.ts", strategy: "stacked-to-main" },
])("uses strict thresholds in a linked workspace: %j", async ({ lines, last, strategy }) => {
  const r = repoWith(lines, last);
  const wt = join(r.dir, "..", `${r.dir.split("/").at(-1)}-work`);
  git(r.dir, "checkout", "main", "--quiet");
  git(r.dir, "worktree", "add", "--quiet", wt, branch);
  try {
    setGlobalPrStrategyMode("ask");
    setPrStrategyMode(r.dir, "stacked-main");
    const fake = new FakeGhRunner();
    const result = await invoke(fake, r.dir, { workspace: wt });
    expect(result.details).toMatchObject({ ok: true, strategy });
    expect(
      fake.calls
        .filter((c) => c.args[0] === "diff" && c.args.includes("--numstat"))
        .map((c) => c.cwd),
    ).toContain(wt);
    expect([...fake.prs.values()].some((p) => p.body.includes(body[0]!))).toBe(
      strategy === "single-pr",
    );
  } finally {
    git(r.dir, "worktree", "remove", "--force", wt);
  }
});
it("rejects a foreign workspace before applying ask mode", async () => {
  const r = repoWith([1]);
  setPrStrategyMode(r.dir, "ask");
  const foreign = makeRepo();
  const fake = new FakeGhRunner();
  const before = state(r);
  const result = await invoke(fake, r.dir, { workspace: foreign.dir }).catch((e) =>
    e.message.replaceAll(r.dir, "<repo>").replaceAll(foreign.dir, "<foreign>"),
  );
  expect(result).toBe(
    'pr_publish: workspace "<foreign>" is not a worktree of this repository (session cwd "<repo>"): git common dirs differ (<foreign>/.git != <repo>/.git)',
  );
  readonly(fake);
  expect(state(r)).toBe(before);
});
it("unknown candidacy with failed count precedes a missing body and makes no mutation", async () => {
  const r = repoWith([1, 1, 1]);
  setPrStrategyMode(r.dir, "stacked-main");
  const fake = new FakeGhRunner();
  const before = state(r);
  await expect(
    invoke(fake, r.dir, { branch: "feat/nonexistent", body: undefined }),
  ).rejects.toThrow(
    'pr_publish: chain candidacy could not be determined for branch "feat/nonexistent" in mode active: stacked-main: the candidate facts are unknown (commit count or authored-line diff could not be resolved), so chain candidacy is unproven and an omitted strategy cannot be resolved safely. Refusing on an unknown candidacy before any mutation: resolve the underlying git/gh error and retry, or pass an explicit strategy.',
  );
  readonly(fake);
  expect(state(r)).toBe(before);
});

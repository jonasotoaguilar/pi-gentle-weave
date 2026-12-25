import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearPrStrategyMode,
  getGlobalPrStrategyMode,
  getPrStrategyMode,
  globalPrStrategyModeFile,
  isChainCandidate,
  isPrStrategyMode,
  PR_STRATEGY_MODES,
  prStrategyModeFile,
  prStrategyModeLine,
  prStrategyState,
  setGlobalPrStrategyMode,
  setPrStrategyMode,
  strategyRefusalForMode,
} from "../../../lib/chained-pr/pr-strategy-mode.ts";
import { cleanupTempDirs, makeRepo, makeSourceBranch } from "./helpers.ts";

let previousGlobalFile: string | undefined;
let globalDir: string;

beforeEach(() => {
  previousGlobalFile = process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  globalDir = mkdtempSync(join(tmpdir(), "pr-strategy-global-"));
  process.env.PI_WORKSPACES_PR_STRATEGY_FILE = join(globalDir, "global.json");
});

afterEach(() => {
  cleanupTempDirs();
  rmSync(globalDir, { recursive: true, force: true });
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  else process.env.PI_WORKSPACES_PR_STRATEGY_FILE = previousGlobalFile;
});

describe("pr-strategy mode store (S10)", () => {
  it("lists the four modes and defaults to ask when nothing is stored", () => {
    expect(PR_STRATEGY_MODES).toEqual(["ask", "single-pr", "stacked-main", "feature-main"]);
    const { dir } = makeRepo();
    expect(getPrStrategyMode(dir)).toBe("ask");
    expect(isPrStrategyMode("single-pr")).toBe(true);
    expect(isPrStrategyMode("bogus")).toBe(false);
    expect(isPrStrategyMode(undefined)).toBe(false);
  });

  it("persists the selected mode durably per repository and reads it back", () => {
    const { dir } = makeRepo();
    setPrStrategyMode(dir, "stacked-main");
    expect(getPrStrategyMode(dir)).toBe("stacked-main");
    // A subdirectory of the same repository shares the common-dir store.
    const subdir = join(dir, "sub");
    mkdirSync(subdir);
    expect(getPrStrategyMode(subdir)).toBe("stacked-main");
    setPrStrategyMode(dir, "ask");
    expect(getPrStrategyMode(dir)).toBe("ask");
  });

  it("falls back to ask when the stored file is unreadable or malformed", () => {
    const { dir } = makeRepo();
    setPrStrategyMode(dir, "feature-main");
    const file = prStrategyModeFile(dir);
    expect(file).not.toBeNull();
    writeFileSync(file as string, "not json", "utf8");
    expect(getPrStrategyMode(dir)).toBe("ask");
    writeFileSync(file as string, JSON.stringify({ mode: "nope" }), "utf8");
    expect(getPrStrategyMode(dir)).toBe("ask");
  });

  it("refuses to write outside a git repository and reads ask there", () => {
    const plain = mkdtempSync(join(tmpdir(), "pr-strategy-plain-"));
    expect(getPrStrategyMode(plain)).toBe("ask");
    expect(prStrategyModeFile(plain)).toBeNull();
    expect(() => setPrStrategyMode(plain, "single-pr")).toThrow(/not a git repository/);
  });

  it("states the active mode as exactly `mode active: <mode>` with no decision rule (S11 round 7, supersedes the meaning suffix)", () => {
    expect(prStrategyModeLine("ask")).toBe("mode active: ask");
    expect(prStrategyModeLine("single-pr")).toBe("mode active: single-pr");
    expect(prStrategyModeLine("stacked-main")).toBe("mode active: stacked-main");
    expect(prStrategyModeLine("feature-main")).toBe("mode active: feature-main");
    expect(prStrategyModeLine("feature-main")).not.toContain("chain candidate uses");
  });
});

describe("pr-strategy global default", () => {
  it("points the global file at the explicit override when set, else the Pi agent dir", () => {
    expect(globalPrStrategyModeFile()).toBe(process.env.PI_WORKSPACES_PR_STRATEGY_FILE);
  });

  it("a repository with no override inherits the global default, and a project override wins", () => {
    expect(getGlobalPrStrategyMode()).toBe("ask");
    setGlobalPrStrategyMode("feature-main");
    expect(getGlobalPrStrategyMode()).toBe("feature-main");
    const { dir } = makeRepo();
    expect(prStrategyState(dir)).toEqual({
      mode: "feature-main",
      source: "global",
      globalMode: "feature-main",
      projectMode: null,
    });
    expect(getPrStrategyMode(dir)).toBe("feature-main");
    setPrStrategyMode(dir, "single-pr");
    expect(prStrategyState(dir)).toEqual({
      mode: "single-pr",
      source: "project",
      globalMode: "feature-main",
      projectMode: "single-pr",
    });
    expect(getPrStrategyMode(dir)).toBe("single-pr");
  });

  it("clearing the project override returns the repo to the global default", () => {
    setGlobalPrStrategyMode("stacked-main");
    const { dir } = makeRepo();
    expect(clearPrStrategyMode(dir)).toBe(false);
    setPrStrategyMode(dir, "single-pr");
    expect(clearPrStrategyMode(dir)).toBe(true);
    expect(prStrategyState(dir)).toMatchObject({ mode: "stacked-main", source: "global" });
    expect(clearPrStrategyMode(dir)).toBe(false);
  });

  it("without a global file the source is the built-in default ask, and malformed global files are ignored", () => {
    const { dir } = makeRepo();
    expect(prStrategyState(dir)).toEqual({
      mode: "ask",
      source: "default",
      globalMode: "ask",
      projectMode: null,
    });
    const globalFile = process.env.PI_WORKSPACES_PR_STRATEGY_FILE as string;
    writeFileSync(globalFile, "not json", "utf8");
    expect(getPrStrategyMode(dir)).toBe("ask");
    writeFileSync(globalFile, JSON.stringify({ mode: "bogus" }), "utf8");
    expect(getPrStrategyMode(dir)).toBe("ask");
  });

  it("reads the global default from a PI_CODING_AGENT_DIR with a trailing space (trimmed baseline)", () => {
    writeFileSync(
      join(globalDir, "pi-workspaces-pr-strategy.json"),
      JSON.stringify({ mode: "single-pr" }),
      "utf8",
    );
    const previousFile = process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
    process.env.PI_CODING_AGENT_DIR = `${globalDir} `;
    try {
      expect(getGlobalPrStrategyMode()).toBe("single-pr");
      const { dir } = makeRepo();
      expect(getPrStrategyMode(dir)).toBe("single-pr");
    } finally {
      if (previousFile === undefined) delete process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
      else process.env.PI_WORKSPACES_PR_STRATEGY_FILE = previousFile;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("rejects an unknown global mode and refuses to clear outside a git repository", () => {
    expect(() => setGlobalPrStrategyMode("bogus" as never)).toThrow(/unknown mode/);
    const plain = mkdtempSync(join(tmpdir(), "pr-strategy-plain-global-"));
    expect(() => clearPrStrategyMode(plain)).toThrow(/not a git repository/);
  });
});

describe("pr-strategy mode enforcement (S11)", () => {
  it("ask accepts every strategy", () => {
    for (const strategy of ["single-pr", "stacked-to-main", "feature-branch-chain"] as const) {
      expect(strategyRefusalForMode("ask", strategy)).toBeNull();
    }
  });

  it("single-pr mode refuses both chain strategies, naming the mode and /pr-strategy", () => {
    for (const strategy of ["stacked-to-main", "feature-branch-chain"] as const) {
      const refusal = strategyRefusalForMode("single-pr", strategy);
      expect(refusal).toContain("single-pr");
      expect(refusal).toContain("/pr-strategy");
    }
    expect(strategyRefusalForMode("single-pr", "single-pr")).toBeNull();
  });

  it("stacked-main refuses feature-branch-chain and accepts stacked-to-main or single-pr", () => {
    expect(strategyRefusalForMode("stacked-main", "feature-branch-chain")).toContain(
      "mode active: stacked-main",
    );
    expect(strategyRefusalForMode("stacked-main", "single-pr")).toBeNull();
    expect(strategyRefusalForMode("stacked-main", "stacked-to-main")).toBeNull();
  });

  it("feature-main refuses stacked-to-main and accepts feature-branch-chain or single-pr", () => {
    expect(strategyRefusalForMode("feature-main", "stacked-to-main")).toContain(
      "mode active: feature-main",
    );
    expect(strategyRefusalForMode("feature-main", "single-pr")).toBeNull();
    expect(strategyRefusalForMode("feature-main", "feature-branch-chain")).toBeNull();
  });

  it("chain candidate requires >2 commits AND >400 authored lines (S11)", () => {
    expect(isChainCandidate(3, 401)).toBe(true);
    expect(isChainCandidate(3, 400)).toBe(false);
    expect(isChainCandidate(3, 3)).toBe(false);
    expect(isChainCandidate(2, 1000)).toBe(false);
    expect(isChainCandidate(1, 1000)).toBe(false);
  });

  it("a non-candidate chain refuses in stacked-main/feature-main naming the mode and single-pr", () => {
    const notCandidate = { candidate: false, commitCount: 3, authoredLines: 3 };
    const stacked = strategyRefusalForMode("stacked-main", "stacked-to-main", notCandidate);
    expect(stacked).toContain("mode active: stacked-main");
    expect(stacked).toContain("single-pr");
    expect(stacked).toContain("candidate");
    const feature = strategyRefusalForMode("feature-main", "feature-branch-chain", notCandidate);
    expect(feature).toContain("mode active: feature-main");
    expect(feature).toContain("single-pr");
    expect(feature).toContain("candidate");
    // single-pr stays allowed in every mode, candidate or not.
    expect(strategyRefusalForMode("stacked-main", "single-pr", notCandidate)).toBeNull();
    expect(strategyRefusalForMode("feature-main", "single-pr", notCandidate)).toBeNull();
    expect(strategyRefusalForMode("single-pr", "single-pr", notCandidate)).toBeNull();
    // A candidate chain is allowed by its own mode.
    const candidate = { candidate: true, commitCount: 3, authoredLines: 401 };
    expect(strategyRefusalForMode("stacked-main", "stacked-to-main", candidate)).toBeNull();
    expect(strategyRefusalForMode("feature-main", "feature-branch-chain", candidate)).toBeNull();
  });

  it("a proven candidate submitted as single-pr refuses in chain modes naming the active mode (S11 round 8)", () => {
    for (const mode of ["stacked-main", "feature-main"] as const) {
      const refusal = strategyRefusalForMode(mode, "single-pr", {
        candidate: true,
        commitCount: 3,
        authoredLines: 410,
      });
      expect(refusal).toContain(`mode active: ${mode}`);
      expect(refusal).toContain("/pr-strategy");
    }
    // single-pr mode and ask still allow single-pr for a candidate; a
    // non-candidate in a chain mode still uses single-pr.
    const candidate = { candidate: true, commitCount: 3, authoredLines: 410 };
    expect(strategyRefusalForMode("single-pr", "single-pr", candidate)).toBeNull();
    expect(strategyRefusalForMode("ask", "single-pr", candidate)).toBeNull();
    const notCandidate = { candidate: false, commitCount: 3, authoredLines: 3 };
    expect(strategyRefusalForMode("stacked-main", "single-pr", notCandidate)).toBeNull();
    expect(strategyRefusalForMode("feature-main", "single-pr", notCandidate)).toBeNull();
  });

  it("tool execute refuses a proven candidate submitted as single-pr in a chain mode naming the mode, not the one-commit rule (S11 round 8)", async () => {
    const { dir } = makeRepo();
    const body = "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: low";
    const big = (label: string) => `${label}\n`.repeat(200);
    makeSourceBranch(dir, {
      branch: "feature/big-candidate",
      commits: [
        ["a.ts", "feat: a", big("a"), body],
        ["b.ts", "feat: b", big("b"), body],
        ["c.ts", "feat: c", big("c"), body],
      ],
    });
    const { prPublishToolDefinition } = await import("../../../extensions/chained-pr.ts");
    const { FakeGhRunner } = await import("./helpers.ts");
    for (const mode of ["stacked-main", "feature-main"] as const) {
      setPrStrategyMode(dir, mode);
      const fake = new FakeGhRunner();
      const definition = prPublishToolDefinition({ runner: fake });
      const exec = definition.execute(
        "c1",
        {
          branch: "feature/big-candidate",
          strategy: "single-pr",
          body: ["Whole why.", "Whole tested."],
        },
        undefined,
        undefined,
        { cwd: dir } as never,
      );
      await expect(exec).rejects.toThrow(new RegExp(`mode active: ${mode}`));
      await expect(exec).rejects.toThrow(/\/pr-strategy/);
      expect(fake.bodies.size).toBe(0);
    }
  });

  it("a non-candidate chain refuses in ask mode naming the candidate rule and single-pr direct", () => {
    const notCandidate = { candidate: false, commitCount: 3, authoredLines: 3 };
    for (const strategy of ["stacked-to-main", "feature-branch-chain"] as const) {
      const refusal = strategyRefusalForMode("ask", strategy, notCandidate);
      expect(refusal).toContain("mode active: ask");
      expect(refusal).toContain(">2 commits");
      expect(refusal).toContain(">400");
      expect(refusal).toContain("single-pr");
    }
    expect(strategyRefusalForMode("ask", "single-pr", notCandidate)).toBeNull();
    const candidate = { candidate: true, commitCount: 4, authoredLines: 900 };
    expect(strategyRefusalForMode("ask", "stacked-to-main", candidate)).toBeNull();
  });

  it("tool execute refuses a non-candidate chain in feature-main/stacked-main/ask before any mutation (S11)", async () => {
    const { dir } = makeRepo();
    const body = "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: low";
    makeSourceBranch(dir, {
      branch: "feature/small-chain",
      commits: [
        ["a.ts", "feat: a", "a\n", body],
        ["b.ts", "feat: b", "b\n", body],
        ["c.ts", "feat: c", "c\n", body],
      ],
    });
    const { prPublishToolDefinition } = await import("../../../extensions/chained-pr.ts");
    const { FakeGhRunner } = await import("./helpers.ts");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    const exec = (strategy: string) =>
      definition.execute(
        "c1",
        {
          branch: "feature/small-chain",
          strategy,
          body: ["Whole chain why.", "Whole chain tested."],
        },
        undefined,
        undefined,
        {
          cwd: dir,
        } as never,
      );
    setPrStrategyMode(dir, "feature-main");
    await expect(exec("feature-branch-chain")).rejects.toThrow(/mode active: feature-main/);
    await expect(exec("feature-branch-chain")).rejects.toThrow(/single-pr/);
    await expect(exec("feature-branch-chain")).rejects.toThrow(/candidate/);
    setPrStrategyMode(dir, "stacked-main");
    await expect(exec("stacked-to-main")).rejects.toThrow(/mode active: stacked-main/);
    await expect(exec("stacked-to-main")).rejects.toThrow(/single-pr/);
    setPrStrategyMode(dir, "ask");
    await expect(exec("stacked-to-main")).rejects.toThrow(/candidate/);
    await expect(exec("feature-branch-chain")).rejects.toThrow(/>400/);
    // Nothing was published: no PRs, no bodies, no layer branches.
    expect(fake.bodies.size).toBe(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
  });

  it("tool execute accepts a chain candidate (>2 commits, >400 lines) in its chain mode and asks nothing (S11)", async () => {
    const { dir } = makeRepo();
    const body = "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: low";
    const big = (label: string) => `${label}\n`.repeat(200);
    makeSourceBranch(dir, {
      branch: "feature/big-candidate",
      commits: [
        ["a.ts", "feat: a", big("a"), body],
        ["b.ts", "feat: b", big("b"), body],
        ["c.ts", "feat: c", big("c"), body],
      ],
    });
    const { prPublishToolDefinition } = await import("../../../extensions/chained-pr.ts");
    const { FakeGhRunner } = await import("./helpers.ts");
    setPrStrategyMode(dir, "feature-main");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    const result = await definition.execute(
      "c1",
      {
        branch: "feature/big-candidate",
        strategy: "feature-branch-chain",
        checks: [],
        body: ["Whole chain why.", "Whole chain tested."],
      },
      undefined,
      undefined,
      { cwd: dir } as never,
    );
    expect((result.details as { ok: boolean }).ok).toBe(true);
    expect(fake.bodies.size).toBeGreaterThan(0);
  });

  it("lockfile lines do not make a chain a candidate (S11)", async () => {
    const { dir } = makeRepo();
    const body = "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: low";
    const lock = (label: string) => `${label}\n`.repeat(200);
    makeSourceBranch(dir, {
      branch: "feature/lock-only",
      commits: [
        ["package-lock.json", "feat: a", lock("a"), body],
        ["package-lock.json", "feat: b", lock("b"), body],
        ["package-lock.json", "feat: c", lock("c"), body],
      ],
    });
    const { prPublishToolDefinition } = await import("../../../extensions/chained-pr.ts");
    const { FakeGhRunner } = await import("./helpers.ts");
    setPrStrategyMode(dir, "feature-main");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      definition.execute(
        "c1",
        {
          branch: "feature/lock-only",
          strategy: "feature-branch-chain",
          body: ["Whole chain why.", "Whole chain tested."],
        },
        undefined,
        undefined,
        { cwd: dir } as never,
      ),
    ).rejects.toThrow(/candidate/);
    expect(fake.bodies.size).toBe(0);
  });

  it("tool execute refuses a contradicting strategy before any mutation", async () => {
    const { dir } = makeRepo();
    makeSourceBranch(dir, {
      branch: "feature/big-chain",
      commits: [
        ["a.ts", "feat: a", "a\n", "What and why:\nA.\n\nHow it was tested:\nT.\n\nRisk: low"],
        ["b.ts", "feat: b", "b\n", "What and why:\nB.\n\nHow it was tested:\nT.\n\nRisk: low"],
        ["c.ts", "feat: c", "c\n", "What and why:\nC.\n\nHow it was tested:\nT.\n\nRisk: low"],
      ],
    });
    const { prPublishToolDefinition } = await import("../../../extensions/chained-pr.ts");
    const { FakeGhRunner } = await import("./helpers.ts");
    setPrStrategyMode(dir, "single-pr");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      definition.execute(
        "c1",
        { branch: "feature/big-chain", strategy: "stacked-to-main" },
        undefined,
        undefined,
        { cwd: dir } as never,
      ),
    ).rejects.toThrow(/mode active: single-pr/);
    await expect(
      definition.execute(
        "c1",
        {
          branch: "feature/big-chain",
          strategy: "feature-branch-chain",
          body: ["Whole chain why.", "Whole chain tested."],
        },
        undefined,
        undefined,
        { cwd: dir } as never,
      ),
    ).rejects.toThrow(/\/pr-strategy/);
    expect(fake.calls).toHaveLength(0);
    expect(fake.bodies.size).toBe(0);
  });
});

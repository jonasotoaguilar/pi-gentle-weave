/**
 * Tests for the Content Quality evaluation harness (benchmarks/content-quality/, proposal
 * section 9): aggregate math over synthetic D0-D3 records, malformed-record rejection, and the
 * deterministic corpus run (`run.mjs --json`) including a synthetic gate failure on a mutated
 * corpus copy. Both scripts are exercised black-box via node child processes, in temp dirs
 * outside the checkout, so the harness stays a measurement tool with no shipped-code imports.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const benchDir = join(root, "benchmarks/content-quality");
const runScript = join(benchDir, "run.mjs");
const aggregateScript = join(benchDir, "aggregate.mjs");
const corpusDir = join(root, "tests/fixtures/content-quality");

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cq-bench-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function node(args: readonly string[], input?: string) {
  return spawnSync(process.execPath, [...args], {
    cwd: root,
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
  });
}

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    arm: "D0",
    task: "01-comments",
    run: 1,
    tokensIn: 100,
    tokensOut: 50,
    turns: 2,
    latencyMs: 900,
    findings: 3,
    rubric: {
      addedFact: 1,
      audienceFit: 1,
      placement: 1,
      noSessionNarration: 2,
      correctness: 2,
    },
    feedback: { acted: 1, leftWithReason: 1, ignored: 1 },
    necessaryInfoPreserved: true,
    ...overrides,
  };
}

describe("aggregate.mjs", () => {
  it("computes medians, ranges and fractions per arm over synthetic records", () => {
    const lines = [
      record({ arm: "D0", run: 1, tokensIn: 100, tokensOut: 50, turns: 2, latencyMs: 800 }),
      record({
        arm: "D0",
        run: 2,
        tokensIn: 300,
        tokensOut: 100,
        turns: 4,
        latencyMs: 1200,
        findings: 1,
        necessaryInfoPreserved: false,
        abstentions: 2,
        falsePositives: 1,
        feedback: { acted: 3, leftWithReason: 0, ignored: 1 },
      }),
      record({
        arm: "D3",
        run: 1,
        tokensIn: 120,
        tokensOut: 60,
        turns: 3,
        latencyMs: 1100,
        findings: 0,
        rubric: {
          addedFact: 2,
          audienceFit: 2,
          placement: 2,
          noSessionNarration: 2,
          correctness: 2,
        },
        feedback: { acted: 2, leftWithReason: 0, ignored: 0 },
      }),
    ].map((entry) => JSON.stringify(entry));
    const result = node([aggregateScript, "--json"], `${lines.join("\n")}\n`);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as {
      arms: Record<string, unknown>;
      note: string;
    };
    expect(report.note).toContain("no significance");
    const d0 = report.arms.D0 as {
      n: number;
      rubricTotal: { median: number; min: number; max: number };
      tokensTotal: { median: number; min: number; max: number };
      turns: { median: number };
      latencyMs: { median: number };
      findings: { median: number };
      necessaryInfoPreserved: { preserved: number; fraction: number };
      abstentions: number;
      falsePositives: number;
      feedback: { actedFraction: number; leftWithReasonFraction: number; ignoredFraction: number };
    };
    expect(d0.n).toBe(2);
    // rubric total per D0 record is 7 both times; tokens total 150 and 400 -> median 275.
    expect(d0.rubricTotal).toEqual({ median: 7, min: 7, max: 7 });
    expect(d0.tokensTotal).toEqual({ median: 275, min: 150, max: 400 });
    expect(d0.turns.median).toBe(3);
    expect(d0.latencyMs.median).toBe(1000);
    expect(d0.findings.median).toBe(2);
    expect(d0.necessaryInfoPreserved).toEqual({ preserved: 1, fraction: 0.5 });
    expect(d0.abstentions).toBe(2);
    expect(d0.falsePositives).toBe(1);
    expect(d0.feedback.actedFraction).toBeCloseTo(4 / 7);
    expect(d0.feedback.leftWithReasonFraction).toBeCloseTo(1 / 7);
    expect(d0.feedback.ignoredFraction).toBeCloseTo(2 / 7);
    const d3 = report.arms.D3 as { rubricTotal: { median: number } };
    expect(d3.rubricTotal.median).toBe(10);
  });

  it("rejects a malformed record naming the line and field", () => {
    const ok = JSON.stringify(record());
    const bad = JSON.stringify({
      ...record(),
      rubric: {
        addedFact: 3,
        audienceFit: 1,
        placement: 1,
        noSessionNarration: 2,
        correctness: 2,
      },
    });
    const dir = tempDir();
    const file = join(dir, "records.jsonl");
    writeFileSync(file, `${ok}\n${bad}\n`, "utf8");
    const result = node([aggregateScript, file]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("line 2");
    expect(result.stderr).toContain("rubric.addedFact");
  });

  it("rejects invalid JSON naming the line", () => {
    const result = node([aggregateScript, "--json"], `${JSON.stringify(record())}\nnot json\n`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("line 2");
    expect(result.stderr).toContain("invalid JSON");
  });
});

describe("run.mjs deterministic corpus", () => {
  it("exits 0 on the current corpus with the expected report sections and zero false positives", () => {
    const result = node([runScript, "--json"]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as {
      pass: boolean;
      corpus: {
        files: Record<string, number>;
        goodFindings: number;
        scopeFindings: number;
        ambiguousFindings: number;
        perRule: { ruleId: string; recall: number | null; precision: number | null }[];
        classification: { itemsTotal: number; itemsBySurface: Record<string, number> };
        abstention: { coverage: number };
      };
      feedbackCost: { messages: number; maxFindingLinesPerMessage: number };
      suppression: { pass: boolean; messagesForRepeats: number; messagesForChangedText: number };
      latency: { iterations: number; note: string };
      gates: { name: string; pass: boolean }[];
    };
    expect(report.pass).toBe(true);
    expect(report.corpus.goodFindings).toBe(0);
    expect(report.corpus.scopeFindings).toBe(0);
    expect(report.corpus.ambiguousFindings).toBe(0);
    expect(report.corpus.files.bad).toBe(13);
    expect(report.corpus.perRule).toHaveLength(13);
    expect(report.corpus.perRule.every((rule) => rule.recall === 1)).toBe(true);
    expect(report.corpus.classification.itemsTotal).toBeGreaterThan(0);
    expect(report.corpus.abstention.coverage).toBe(1);
    expect(report.feedbackCost.messages).toBeGreaterThan(0);
    expect(report.suppression).toMatchObject({
      pass: true,
      messagesForRepeats: 1,
      messagesForChangedText: 1,
    });
    expect(report.latency.note).toContain("machine-dependent");
    expect(report.gates.every((gate) => gate.pass)).toBe(true);
  }, 30_000);

  it("fails the gate when a synthetic corpus copy loses its expected bad rule", () => {
    const dir = tempDir();
    const corpusCopy = join(dir, "content-quality");
    cpSync(corpusDir, corpusCopy, { recursive: true });
    // Remove the CQ-COM-005 violation: narration comment replaced by innocuous code.
    writeFileSync(
      join(corpusCopy, "bad/CQ-COM-005.ts"),
      "export function parse(): void {}\nexport const cacheSize = 0;\n",
      "utf8",
    );
    const result = node([runScript, "--json", "--corpus", corpusCopy]);
    expect(result.status).not.toBe(0);
    const report = JSON.parse(result.stdout) as {
      pass: boolean;
      corpus: { badMismatches: { file: string }[] };
      gates: { name: string; pass: boolean }[];
    };
    expect(report.pass).toBe(false);
    expect(report.corpus.badMismatches.map((mismatch) => mismatch.file)).toContain(
      "bad/CQ-COM-005.ts",
    );
    expect(report.gates.find((gate) => gate.name === "bad-exact-rule")?.pass).toBe(false);
  }, 30_000);

  it("records a baseline and matches it on a second run", () => {
    const dir = tempDir();
    const baseline = join(dir, "baseline.json");
    const write = node([runScript, "--write-baseline", baseline]);
    expect(write.status).toBe(0);
    const recorded = JSON.parse(readFileSync(baseline, "utf8")) as Record<string, unknown>;
    expect(Object.keys(recorded).sort()).toEqual(
      ["corpus", "feedbackCost", "gates", "suppression"].sort(),
    );
    expect(JSON.stringify(recorded)).not.toContain("latency");
    const check = node([runScript, "--json", "--baseline", baseline]);
    expect(check.status).toBe(0);
  }, 30_000);
});

#!/usr/bin/env node
/**
 * Aggregator for recorded D0-D3 agent-experiment runs (proposal section 9.3).
 *
 * Reads JSONL records (one object per line; a whole-input JSON array is also accepted) from a
 * file argument or stdin, validates each record against the documented schema, and prints
 * per-arm medians and ranges. It never runs agents and makes no significance claims: at pilot
 * N (>= 2 runs per arm per task) only medians and ranges are reported.
 *
 * Record schema (all fields required unless marked optional):
 *   arm                    "D0" | "D1" | "D2" | "D3"
 *   task                   non-empty string (task file stem, e.g. "01-comments")
 *   run                    positive integer (run index within arm+task)
 *   tokensIn, tokensOut    finite numbers >= 0
 *   turns                  finite number >= 0
 *   latencyMs              finite number >= 0
 *   findings               integer >= 0 (findings on the final artifacts)
 *   rubric                 { addedFact, audienceFit, placement, noSessionNarration,
 *                            correctness } each an integer 0..2
 *   feedback               { acted, leftWithReason, ignored } integers >= 0
 *   necessaryInfoPreserved boolean
 *   abstentions            optional integer >= 0 (unnecessary content not created)
 *   falsePositives         optional integer >= 0 (findings judged false positives)
 *
 * Malformed records exit non-zero and name the offending line and field on stderr.
 */

import { readFileSync } from "node:fs";

const ARMS = ["D0", "D1", "D2", "D3"];
const RUBRIC_KEYS = ["addedFact", "audienceFit", "placement", "noSessionNarration", "correctness"];
const FEEDBACK_KEYS = ["acted", "leftWithReason", "ignored"];

function fail(location, field, message) {
  throw new Error(`${location}: ${field} ${message}`);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value, location, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(location, field, "must be a finite number >= 0");
  }
  return value;
}

function nonNegativeInteger(value, location, field) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    fail(location, field, "must be an integer >= 0");
  }
  return value;
}

/** Validate one parsed record; throws an Error naming the location and field. */
export function validateRecord(record, location) {
  if (!isRecord(record)) fail(location, "record", "must be a JSON object");
  if (!ARMS.includes(record.arm)) fail(location, "arm", `must be one of ${ARMS.join(", ")}`);
  if (typeof record.task !== "string" || record.task.trim() === "") {
    fail(location, "task", "must be a non-empty string");
  }
  if (!Number.isInteger(record.run) || record.run < 1) {
    fail(location, "run", "must be a positive integer");
  }
  nonNegativeNumber(record.tokensIn, location, "tokensIn");
  nonNegativeNumber(record.tokensOut, location, "tokensOut");
  nonNegativeNumber(record.turns, location, "turns");
  nonNegativeNumber(record.latencyMs, location, "latencyMs");
  nonNegativeInteger(record.findings, location, "findings");
  if (!isRecord(record.rubric)) fail(location, "rubric", "must be an object");
  for (const key of RUBRIC_KEYS) {
    const value = record.rubric[key];
    if (!Number.isInteger(value) || value < 0 || value > 2) {
      fail(location, `rubric.${key}`, "must be an integer 0..2");
    }
  }
  if (!isRecord(record.feedback)) fail(location, "feedback", "must be an object");
  for (const key of FEEDBACK_KEYS) {
    nonNegativeInteger(record.feedback[key], location, `feedback.${key}`);
  }
  if (typeof record.necessaryInfoPreserved !== "boolean") {
    fail(location, "necessaryInfoPreserved", "must be a boolean");
  }
  if (record.abstentions !== undefined) {
    nonNegativeInteger(record.abstentions, location, "abstentions");
  }
  if (record.falsePositives !== undefined) {
    nonNegativeInteger(record.falsePositives, location, "falsePositives");
  }
  return record;
}

/** Parse JSONL text (or a JSON array) into validated records. Blank lines are skipped. */
export function parseRecords(text) {
  const trimmed = text.trim();
  if (trimmed === "") throw new Error("input: no records (empty input)");
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `input: invalid JSON array (${error instanceof Error ? error.message : error})`,
      );
    }
    return parsed.map((record, index) => validateRecord(record, `record ${index + 1}`));
  }
  const records = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.trim() ?? "";
    if (line === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `line ${index + 1}: invalid JSON (${error instanceof Error ? error.message : error})`,
      );
    }
    records.push(validateRecord(parsed, `line ${index + 1}`));
  }
  if (records.length === 0) throw new Error("input: no records (empty input)");
  return records;
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Summary with median and range; nulls when there are no observations. */
export function summarize(values) {
  if (values.length === 0) return { median: null, min: null, max: null };
  return {
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

function fraction(numerator, denominator) {
  return denominator === 0 ? null : numerator / denominator;
}

function rubricTotal(record) {
  return RUBRIC_KEYS.reduce((sum, key) => sum + record.rubric[key], 0);
}

/** Aggregate validated records per arm. Arms with no records are omitted. */
export function aggregate(records) {
  const arms = {};
  for (const arm of ARMS) {
    const group = records.filter((record) => record.arm === arm);
    if (group.length === 0) continue;
    const feedbackTotals = Object.fromEntries(
      FEEDBACK_KEYS.map((key) => [key, group.reduce((sum, r) => sum + r.feedback[key], 0)]),
    );
    const feedbackTotal = FEEDBACK_KEYS.reduce((sum, key) => sum + feedbackTotals[key], 0);
    arms[arm] = {
      n: group.length,
      rubricTotal: summarize(group.map(rubricTotal)),
      rubricByCriterion: Object.fromEntries(
        RUBRIC_KEYS.map((key) => [key, summarize(group.map((r) => r.rubric[key]))]),
      ),
      tokensIn: summarize(group.map((r) => r.tokensIn)),
      tokensOut: summarize(group.map((r) => r.tokensOut)),
      tokensTotal: summarize(group.map((r) => r.tokensIn + r.tokensOut)),
      turns: summarize(group.map((r) => r.turns)),
      latencyMs: summarize(group.map((r) => r.latencyMs)),
      findings: summarize(group.map((r) => r.findings)),
      necessaryInfoPreserved: {
        preserved: group.filter((r) => r.necessaryInfoPreserved).length,
        fraction: fraction(group.filter((r) => r.necessaryInfoPreserved).length, group.length),
      },
      abstentions: group.reduce((sum, r) => sum + (r.abstentions ?? 0), 0),
      falsePositives: group.reduce((sum, r) => sum + (r.falsePositives ?? 0), 0),
      feedback: {
        counts: feedbackTotals,
        total: feedbackTotal,
        actedFraction: fraction(feedbackTotals.acted, feedbackTotal),
        leftWithReasonFraction: fraction(feedbackTotals.leftWithReason, feedbackTotal),
        ignoredFraction: fraction(feedbackTotals.ignored, feedbackTotal),
      },
    };
  }
  return {
    arms,
    note: "medians and ranges only; no significance is claimed at pilot N",
  };
}

function formatSummary(summary) {
  if (summary.median === null) return "n/a";
  return `median ${summary.median} (range ${summary.min}..${summary.max})`;
}

function formatFraction(value) {
  return value === null ? "n/a" : value.toFixed(2);
}

function printHuman(result) {
  const lines = ["# D0-D3 agent-experiment aggregation", ""];
  for (const arm of ARMS) {
    const data = result.arms[arm];
    if (data === undefined) continue;
    lines.push(
      `## ${arm} (n=${data.n})`,
      `- rubric total: ${formatSummary(data.rubricTotal)}`,
      `- tokens total: ${formatSummary(data.tokensTotal)}`,
      `- turns: ${formatSummary(data.turns)}`,
      `- latencyMs: ${formatSummary(data.latencyMs)}`,
      `- findings on final artifacts: ${formatSummary(data.findings)}`,
      `- necessary info preserved: ${data.necessaryInfoPreserved.preserved}/${data.n}` +
        ` (${formatFraction(data.necessaryInfoPreserved.fraction)})`,
      `- abstentions observed: ${data.abstentions}`,
      `- false positives observed: ${data.falsePositives}`,
      `- feedback acted/left-with-reason/ignored: ` +
        `${formatFraction(data.feedback.actedFraction)}/` +
        `${formatFraction(data.feedback.leftWithReasonFraction)}/` +
        `${formatFraction(data.feedback.ignoredFraction)}` +
        ` (counts ${data.feedback.counts.acted}/${data.feedback.counts.leftWithReason}/` +
        `${data.feedback.counts.ignored})`,
      "",
    );
  }
  lines.push(`Note: ${result.note}.`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function main(argv) {
  const json = argv.includes("--json");
  const file = argv.find((arg) => arg !== "--json" && !arg.startsWith("-"));
  let text;
  try {
    text = file === undefined ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  } catch (error) {
    process.stderr.write(
      `aggregate: cannot read input${file === undefined ? " from stdin" : ` ${file}`}` +
        `: ${error instanceof Error ? error.message : error}\n`,
    );
    return 1;
  }
  let result;
  try {
    result = aggregate(parseRecords(text));
  } catch (error) {
    process.stderr.write(`aggregate: ${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printHuman(result);
  return 0;
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href.replace(/\\/g, "/");
if (invokedAsScript) process.exit(main(process.argv.slice(2)));

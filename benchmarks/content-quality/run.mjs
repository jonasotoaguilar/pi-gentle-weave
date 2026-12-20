#!/usr/bin/env node
/**
 * Deterministic evaluation harness for the Content Quality module (proposal section 9).
 *
 * Measures only what is reproducible: corpus metrics over
 * `tests/fixtures/content-quality/**` driven through the real pipeline
 * (`changesFromToolResult` / `classify` / `detectFindings`, plus `evaluateToolResult` for
 * feedback cost, suppression and latency), the rendered-feedback budget, a suppression
 * simulation, and promotion gates. No model calls, no network, no writes inside the checkout
 * (scratch, if any, lives in a system temp dir the caller provides via `--baseline` /
 * `--write-baseline` paths). Stochastic D0-D3 agent runs are NOT executed here; see README.md.
 *
 * The library pipeline is TypeScript with parameter properties, which Node's strip-only mode
 * cannot load. When started plain, this script makes itself loadable: it re-executes once with
 * `--experimental-transform-types` when the running Node accepts that flag (Node 22/24), and on
 * newer Node (where the flag was removed) it registers a tiny loader that rewrites parameter
 * properties and strips types via the built-in `stripTypeScriptTypes`. Stdout stays clean:
 * `--json` prints only the JSON report.
 *
 * Exit code: 0 when every gate passes (and a requested `--baseline` matches), non-zero otherwise.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const selfPath = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
const isMain = invokedFile !== "" && pathToFileURL(invokedFile).href === import.meta.url;

const TRANSFORM_FLAG = "--experimental-transform-types";
if (
  isMain &&
  !process.execArgv.includes(TRANSFORM_FLAG) &&
  process.env.PI_CQ_BENCH_REEXEC !== "1"
) {
  const probe = spawnSync(process.execPath, [TRANSFORM_FLAG, "--version"], { encoding: "utf8" });
  if (probe.status === 0) {
    const child = spawnSync(
      process.execPath,
      [TRANSFORM_FLAG, selfPath, ...process.argv.slice(2)],
      { stdio: "inherit", env: { ...process.env, PI_CQ_BENCH_REEXEC: "1" } },
    );
    process.exit(child.status ?? 1);
  }
  // Node without the transform flag (removed in newer majors): register a loader that
  // rewrites TypeScript parameter properties (the one syntax strip mode cannot handle,
  // and the only such construct in the pipeline graph) and then strips types with the
  // built-in `stripTypeScriptTypes`.
  const loaderSource = [
    'import { stripTypeScriptTypes } from "node:module";',
    'import { readFile } from "node:fs/promises";',
    'import { fileURLToPath } from "node:url";',
    "function rewriteParameterProperties(source) {",
    "  return source.replace(/constructor\\s*\\(([^)]*)\\)\\s*\\{/g, (match, params) => {",
    '    if (params.includes("=>")) return match;',
    "    const props = [];",
    '    const clean = params.split(",").map((param) => {',
    "      const found = param.match(/^(\\s*)((?:(?:private|public|protected|readonly)\\s+)+)(\\w+)/);",
    "      if (found === null) return param;",
    "      props.push(found[3]);",
    "      return found[1] + found[3] + param.slice(found[0].length);",
    '    }).join(",");',
    "    if (props.length === 0) return match;",
    '    const assignments = props.map((name) => "this." + name + " = " + name + ";").join(" ");',
    '    return "constructor(" + clean + ") { " + assignments + " ";',
    "  });",
    "}",
    "export async function load(url, context, nextLoad) {",
    '  if (url.endsWith(".ts")) {',
    '    const source = await readFile(fileURLToPath(url), "utf8");',
    '    const js = stripTypeScriptTypes(rewriteParameterProperties(source), { mode: "strip" });',
    '    return { format: "module", source: js, shortCircuit: true };',
    "  }",
    "  return nextLoad(url, context);",
    "}",
  ].join("\n");
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, import.meta.url);
}

// --- helpers (pure) -------------------------------------------------------------

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Nearest-rank percentile: index ceil(p * n) - 1 of the sorted samples. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1] ?? null;
}

export function summarize(values) {
  if (values.length === 0) return { median: null, min: null, max: null };
  return { median: median(values), min: Math.min(...values), max: Math.max(...values) };
}

/** JSON.stringify with recursively sorted object keys (arrays keep order). */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

/** Top-level keys of `current` whose value differs from `expected` (for baseline diffs). */
function differingKeys(current, expected) {
  if (!current || typeof current !== "object" || !expected || typeof expected !== "object") {
    return deepEqual(current, expected) ? [] : ["<root>"];
  }
  const keys = new Set([...Object.keys(current), ...Object.keys(expected)]);
  return [...keys].filter((key) => !deepEqual(current[key], expected[key])).sort();
}

function parseArgs(argv) {
  const args = { json: false, baseline: null, writeBaseline: null, corpus: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--json") args.json = true;
    else if (arg === "--baseline") args.baseline = argv[++index] ?? null;
    else if (arg === "--write-baseline") args.writeBaseline = argv[++index] ?? null;
    else if (arg === "--corpus") args.corpus = argv[++index] ?? null;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

// --- corpus driving --------------------------------------------------------------

const LOGICAL_ROOT = "tests/fixtures/content-quality";
const HUNK_DRIVEN = new Set(["CQ-DST-001", "CQ-DOC-004"]);
const LATENCY_ITERATIONS = 100;

function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out.sort();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(selfPath, "../../..");
  const corpusDir =
    args.corpus === null ? join(repoRoot, "tests/fixtures/content-quality") : resolve(args.corpus);

  const [
    { classify },
    { detectFindings },
    { changesFromToolResult },
    { profileForPath },
    { scan },
    { RULES },
    { defaultContentQualityConfig, resolveProfile },
    { createContentQualityState },
    { evaluateToolResult },
  ] = await Promise.all([
    import("../../lib/content-quality/classify/surface.ts"),
    import("../../lib/content-quality/detect/registry.ts"),
    import("../../lib/content-quality/extract/changes.ts"),
    import("../../lib/content-quality/extract/languages.ts"),
    import("../../lib/content-quality/extract/lexer.ts"),
    import("../../lib/content-quality/policy/catalog.ts"),
    import("../../lib/content-quality/policy/profile.ts"),
    import("../../lib/content-quality/feedback/state.ts"),
    import("../../lib/content-quality/run.ts"),
  ]);

  function corpusProfile() {
    const profile = resolveProfile(defaultContentQualityConfig);
    return {
      ...profile,
      exclusions: profile.exclusions.filter((glob) => glob !== "**/fixtures/**"),
    };
  }
  function enabledProfile(patch) {
    const profile = resolveProfile({ ...defaultContentQualityConfig, ...patch });
    return {
      ...profile,
      exclusions: profile.exclusions.filter((glob) => glob !== "**/fixtures/**"),
    };
  }

  const logical = (relativePath) => `${LOGICAL_ROOT}/${relativePath}`;

  /** Resolve a logical corpus path to a real file (repo checkout first, corpus copy second). */
  function corpusDeps(currentFile, currentText) {
    const resolvePath = (path) => {
      if (path === currentFile) return null; // sentinel: current text below
      if (path.startsWith(`${LOGICAL_ROOT}/`)) {
        return join(corpusDir, path.slice(LOGICAL_ROOT.length + 1));
      }
      return join(repoRoot, path);
    };
    return {
      fileExists: (path) => path === currentFile || existsSync(resolvePath(path)),
      readFile: (path) => {
        if (path === currentFile) return currentText;
        const target = resolvePath(path);
        return target !== null && existsSync(target) ? readFileSync(target, "utf8") : null;
      },
    };
  }

  function peerDoc(relativePath) {
    const full = join(corpusDir, relativePath);
    return existsSync(full)
      ? [{ file: logical(relativePath), text: readFileSync(full, "utf8") }]
      : [];
  }

  /** Classify + detect one whole-file fixture (mirrors tests detect-corpus). */
  function runWholeFile(relativePath, text, opts = {}) {
    const file = logical(relativePath);
    const profile = opts.profile ?? corpusProfile();
    const language = profileForPath(file);
    const items =
      language === null
        ? []
        : classify({
            file,
            text,
            language,
            items: scan(language, text),
            change: { added: text, wholeFile: true },
            origin: { toolCallId: "bench", toolName: "write" },
            profile,
          });
    const findings =
      language === null
        ? []
        : detectFindings({
            items,
            hunks: [{ file, added: text, wholeFile: true }],
            profile,
            ...corpusDeps(file, text),
            ...(opts.otherDocs !== undefined ? { otherDocs: opts.otherDocs } : {}),
          });
    return { items, findings };
  }

  function wholeFileOptions(relativePath) {
    const stem = relativePath
      .split("/")
      .pop()
      .replace(/\.[^.]+$/, "");
    if (stem === "CQ-UI-005") {
      return {
        profile: enabledProfile({
          rules: { "CQ-UI-005": "review" },
          terminology: { "Sign in": ["Log in"] },
        }),
      };
    }
    if (stem === "CQ-UI-006") {
      return { profile: enabledProfile({ rules: { "CQ-UI-006": "review" } }) };
    }
    if (stem === "CQ-DOC-002") return { otherDocs: peerDoc("peers/doc-002-peer.md") };
    return {};
  }

  function ambiguousOptions(relativePath) {
    if (relativePath.includes("ui-006")) {
      return { profile: enabledProfile({ rules: { "CQ-UI-006": "review" } }) };
    }
    if (relativePath.includes("doc-002")) {
      return { otherDocs: peerDoc("ambiguous/doc-002-unrelated.peer.md") };
    }
    return {};
  }

  const badFiles = walk(join(corpusDir, "bad"));
  const goodFiles = walk(join(corpusDir, "good"));
  const scopeFiles = walk(join(corpusDir, "scope"));
  const ambiguousFiles = walk(join(corpusDir, "ambiguous")).filter(
    (file) => !file.endsWith(".peer.md"),
  );
  const hunkFiles = walk(join(corpusDir, "hunks")).filter((file) => file.endsWith(".json"));

  const itemsBySurface = {};
  const countItems = (items) => {
    for (const item of items) {
      itemsBySurface[item.surface] = (itemsBySurface[item.surface] ?? 0) + 1;
    }
  };

  // good / scope under the default corpus profile: any finding is a false positive.
  const goodResults = new Map();
  for (const file of goodFiles) {
    const rel = `good/${file.split("/").pop()}`;
    const result = runWholeFile(rel, readFileSync(file, "utf8"));
    countItems(result.items);
    goodResults.set(rel, result.findings);
  }
  const scopeResults = new Map();
  for (const file of scopeFiles) {
    const rel = `scope/${file.split("/").pop()}`;
    const result = runWholeFile(rel, readFileSync(file, "utf8"));
    countItems(result.items);
    scopeResults.set(rel, result.findings);
  }

  const ambiguousResults = new Map();
  for (const file of ambiguousFiles) {
    const rel = `ambiguous/${file.split("/").pop()}`;
    const result = runWholeFile(rel, readFileSync(file, "utf8"), ambiguousOptions(rel));
    countItems(result.items);
    ambiguousResults.set(rel, result.findings);
  }

  // bad files: preferred profile/context per rule (as in the corpus test).
  const badResults = new Map();
  for (const file of badFiles) {
    const rel = `bad/${file.split("/").pop()}`;
    const result = runWholeFile(rel, readFileSync(file, "utf8"), wholeFileOptions(rel));
    countItems(result.items);
    badResults.set(rel, result.findings);
  }

  // hunks through the changes adapter, exactly like a finished edit tool result.
  const hunkCases = [];
  for (const file of hunkFiles) {
    const name = file.split("/").pop();
    const pair = JSON.parse(readFileSync(file, "utf8"));
    const hunks = changesFromToolResult({
      toolName: "edit",
      isError: false,
      toolCallId: "bench-hunks",
      input: { path: pair.file, edits: [{ oldText: pair.oldText, newText: pair.newText }] },
    });
    const profile = corpusProfile();
    const language = profileForPath(pair.file);
    const items =
      language === null
        ? []
        : classify({
            file: pair.file,
            text: pair.newText,
            language,
            items: scan(language, pair.newText),
            change: {
              added: pair.newText,
              hunkOldText: pair.oldText,
              hunkNewText: pair.newText,
            },
            origin: { toolCallId: "bench-hunks", toolName: "edit" },
            profile,
          });
    const findings =
      language === null
        ? []
        : detectFindings({
            items,
            hunks,
            profile,
            fileExists: () => false,
            readFile: (path) => (path === pair.file ? pair.newText : null),
          });
    const actual = [...new Set(findings.map((finding) => finding.ruleId))].sort();
    const expected = [...pair.expected].sort();
    hunkCases.push({
      file: name,
      expected,
      actual,
      pass: deepEqual(actual, expected),
    });
  }

  // per-rule precision/recall (files, not findings; precision null when not definable).
  const falsePositiveFilesByRule = new Map();
  for (const findings of [...goodResults.values(), ...scopeResults.values()]) {
    for (const ruleId of new Set(findings.map((finding) => finding.ruleId))) {
      falsePositiveFilesByRule.set(ruleId, (falsePositiveFilesByRule.get(ruleId) ?? 0) + 1);
    }
  }
  const perRule = RULES.map((rule) => {
    const hunkDriven = HUNK_DRIVEN.has(rule.id);
    let detected = null;
    if (hunkDriven) {
      detected =
        hunkCases.some((c) => c.expected.includes(rule.id) && c.actual.includes(rule.id)) ||
        !hunkCases.some((c) => c.expected.includes(rule.id));
      // If no hunk case expects this rule, recall is not definable from hunks.
      if (!hunkCases.some((c) => c.expected.includes(rule.id))) detected = null;
    } else {
      const entry = [...badResults.entries()].find(([name]) =>
        name.replace(/\.[^.]+$/, "").endsWith(rule.id),
      );
      detected =
        entry === undefined
          ? null
          : [...new Set(entry[1].map((finding) => finding.ruleId))].includes(rule.id);
    }
    const fpFiles = falsePositiveFilesByRule.get(rule.id) ?? 0;
    const tp = detected === true ? 1 : 0;
    const precision = detected === null ? null : tp + fpFiles === 0 ? null : tp / (tp + fpFiles);
    return {
      ruleId: rule.id,
      surface: rule.surface,
      kind: rule.kind,
      source: hunkDriven ? "hunks" : "bad",
      badDetected: detected,
      recall: detected === null ? null : detected ? 1 : 0,
      falsePositiveFiles: fpFiles,
      precision,
    };
  });

  const badMismatches = [];
  for (const [rel, findings] of badResults) {
    const stem = rel
      .split("/")
      .pop()
      .replace(/\.[^.]+$/, "");
    if (HUNK_DRIVEN.has(stem)) continue;
    const actual = [...new Set(findings.map((finding) => finding.ruleId))].sort();
    if (!deepEqual(actual, [stem])) badMismatches.push({ file: rel, expected: [stem], actual });
  }

  const goodFindingsTotal = [...goodResults.values()].reduce((n, f) => n + f.length, 0);
  const scopeFindingsTotal = [...scopeResults.values()].reduce((n, f) => n + f.length, 0);
  const ambiguousFindingsTotal = [...ambiguousResults.values()].reduce((n, f) => n + f.length, 0);
  const hunkMismatches = hunkCases.filter((c) => !c.pass);

  // abstention probes: unknown language and unknown anchor must yield silence.
  const benchProfile = corpusProfile();
  function evaluate(content, file, profile = benchProfile, state = createContentQualityState()) {
    return evaluateToolResult(
      { toolName: "write", input: { path: file, content }, isError: false, toolCallId: "bench" },
      state,
      profile,
      { fileExists: () => false, readFile: () => null },
    );
  }
  const probes = [
    {
      name: "unknown-language",
      file: "src/data.xyzq",
      content: "// Changed the parser to reject empty tokens yesterday.\nexport const value = 1;\n",
    },
    {
      name: "unknown-anchor",
      file: "src/probe.ts",
      content: 'const q = "hello world this plain string is narration";\nexport const value = q;\n',
    },
  ].map((probe) => {
    const plan = evaluate(probe.content, probe.file);
    return {
      name: probe.name,
      messages: plan.message === null ? 0 : 1,
      abstained: plan.message === null,
    };
  });

  // feedback cost over the bad corpus through evaluateToolResult (fresh state per file).
  const messages = [];
  for (const file of badFiles) {
    const rel = `bad/${file.split("/").pop()}`;
    const stem = rel
      .split("/")
      .pop()
      .replace(/\.[^.]+$/, "");
    if (HUNK_DRIVEN.has(stem)) continue;
    const text = readFileSync(file, "utf8");
    const opts = wholeFileOptions(rel);
    const plan = evaluateToolResult(
      {
        toolName: "write",
        input: { path: logical(rel), content: text },
        isError: false,
        toolCallId: "bench",
      },
      createContentQualityState(),
      opts.profile ?? benchProfile,
      {
        ...corpusDeps(logical(rel), text),
        ...(opts.otherDocs !== undefined ? { otherDocs: opts.otherDocs } : {}),
      },
    );
    if (plan.message !== null) messages.push(plan.message);
  }
  const wordsOf = (text) => text.trim().split(/\s+/).filter(Boolean).length;
  const findingLinesOf = (text) => text.split("\n").filter((line) => line.startsWith("- ")).length;
  const feedbackCost = {
    messages: messages.length,
    words: summarize(messages.map(wordsOf)),
    chars: summarize(messages.map((m) => m.length)),
    maxFindingLinesPerMessage: messages.length ? Math.max(...messages.map(findingLinesOf)) : 0,
  };

  // suppression simulation: same bad write 3x -> exactly 1 message; changed text -> 1 more.
  const com005Path = badFiles.find((f) => f.endsWith("CQ-COM-005.ts"));
  const com005Text = com005Path === undefined ? "" : readFileSync(com005Path, "utf8");
  const com005File = logical("bad/CQ-COM-005.ts");
  const suppressionState = createContentQualityState();
  let repeatMessages = 0;
  for (let index = 0; index < 3; index++) {
    const plan = evaluate(com005Text, com005File, benchProfile, suppressionState);
    if (plan.message !== null) repeatMessages++;
  }
  const changedText = com005Text.replace("reject empty tokens", "reject blank tokens");
  const changedPlan = evaluate(changedText, com005File, benchProfile, suppressionState);
  const suppression = {
    repeats: 3,
    messagesForRepeats: repeatMessages,
    messagesForChangedText: changedPlan.message === null ? 0 : 1,
    pass: repeatMessages === 1 && changedPlan.message !== null,
  };

  // latency: machine-dependent, labelled, excluded from the baseline and from gates.
  const samples = [];
  for (let index = 0; index < LATENCY_ITERATIONS; index++) {
    const started = performance.now();
    evaluate(com005Text, com005File, benchProfile, createContentQualityState());
    samples.push(performance.now() - started);
  }
  const latency = {
    iterations: LATENCY_ITERATIONS,
    medianMs: median(samples),
    p95Ms: percentile(samples, 0.95),
    note: "machine-dependent; excluded from baseline comparison and from gates",
  };

  const gates = [
    {
      name: "good-zero-findings",
      pass: goodFindingsTotal === 0,
      detail: `${goodFindingsTotal} finding(s) on good/`,
    },
    {
      name: "scope-zero-findings",
      pass: scopeFindingsTotal === 0,
      detail: `${scopeFindingsTotal} finding(s) on scope/`,
    },
    {
      name: "bad-exact-rule",
      pass: badMismatches.length === 0,
      detail:
        badMismatches.length === 0
          ? "every non-hunk bad fixture yields exactly its expected rule"
          : badMismatches
              .map((m) => `${m.file}: expected ${m.expected} got ${m.actual}`)
              .join("; "),
    },
    {
      name: "ambiguous-expected-silence",
      pass: ambiguousFindingsTotal === 0,
      detail: `${ambiguousFindingsTotal} finding(s) on ambiguous/`,
    },
    {
      name: "hunks-expected",
      pass: hunkMismatches.length === 0,
      detail:
        hunkMismatches.length === 0
          ? "every hunk case yields exactly its expected rules"
          : hunkMismatches
              .map((m) => `${m.file}: expected ${m.expected} got ${m.actual}`)
              .join("; "),
    },
    {
      name: "abstention-probes",
      pass: probes.every((probe) => probe.abstained),
      detail: probes.map((p) => `${p.name}:${p.abstained ? "abstained" : "reported"}`).join(", "),
    },
    {
      name: "suppression",
      pass: suppression.pass,
      detail: `3 repeats -> ${suppression.messagesForRepeats} message(s); changed text -> ${suppression.messagesForChangedText}`,
    },
    {
      name: "feedback-budget",
      pass: feedbackCost.maxFindingLinesPerMessage <= benchProfile.maxFindingsPerToolCall,
      detail:
        `max finding lines per message ${feedbackCost.maxFindingLinesPerMessage}` +
        ` <= maxFindingsPerToolCall ${benchProfile.maxFindingsPerToolCall}`,
    },
  ];

  const classification = {
    itemsTotal: Object.values(itemsBySurface).reduce((sum, n) => sum + n, 0),
    itemsBySurface,
  };

  const deterministic = {
    corpus: {
      files: {
        bad: badFiles.length,
        good: goodFiles.length,
        scope: scopeFiles.length,
        ambiguous: ambiguousFiles.length,
        hunks: hunkFiles.length,
      },
      goodFindings: goodFindingsTotal,
      scopeFindings: scopeFindingsTotal,
      ambiguousFindings: ambiguousFindingsTotal,
      badMismatches,
      hunkCases,
      perRule,
      classification,
      abstention: {
        probes,
        coverage:
          probes.length === 0 ? null : probes.filter((p) => p.abstained).length / probes.length,
        scopeZeroRate:
          scopeFiles.length === 0
            ? null
            : [...scopeResults.values()].filter((f) => f.length === 0).length / scopeFiles.length,
      },
    },
    feedbackCost,
    suppression,
    gates,
  };

  const report = {
    ...deterministic,
    latency,
    pass: gates.every((gate) => gate.pass),
  };

  let baselineMismatch = null;
  if (args.writeBaseline !== null) {
    writeFileSync(args.writeBaseline, `${JSON.stringify(deterministic, null, 2)}\n`, "utf8");
  }
  if (args.baseline !== null) {
    let baseline;
    try {
      baseline = JSON.parse(readFileSync(args.baseline, "utf8"));
    } catch (error) {
      process.stderr.write(
        `baseline: cannot read ${args.baseline}: ${error instanceof Error ? error.message : error}\n`,
      );
      baselineMismatch = ["<unreadable>"];
    }
    if (baselineMismatch === null) {
      const keys = differingKeys(deterministic, baseline);
      if (keys.length > 0) baselineMismatch = keys;
    }
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const fmt = (s) =>
      s.median === null ? "n/a" : `median ${s.median} (range ${s.min}..${s.max})`;
    const lines = [
      "# Content Quality deterministic evaluation",
      "",
      `corpus: bad=${badFiles.length} good=${goodFiles.length} scope=${scopeFiles.length}` +
        ` ambiguous=${ambiguousFiles.length} hunks=${hunkFiles.length}`,
      `findings: good=${goodFindingsTotal} scope=${scopeFindingsTotal} ambiguous=${ambiguousFindingsTotal}`,
      `bad mismatches: ${badMismatches.length}; hunk mismatches: ${hunkMismatches.length}`,
      `classification items: ${classification.itemsTotal} ${JSON.stringify(itemsBySurface)}`,
      `feedback cost (${feedbackCost.messages} messages): words ${fmt(feedbackCost.words)}; chars ${fmt(feedbackCost.chars)}`,
      `suppression: 3 repeats -> ${suppression.messagesForRepeats}; changed -> ${suppression.messagesForChangedText}`,
      `latency (${latency.iterations} iterations, machine-dependent): median ${latency.medianMs}ms p95 ${latency.p95Ms}ms`,
      "",
      "gates:",
      ...gates.map((gate) => `- ${gate.name}: ${gate.pass ? "PASS" : "FAIL"} (${gate.detail})`),
      "",
      `result: ${report.pass ? "PASS" : "FAIL"}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  if (baselineMismatch !== null) {
    process.stderr.write(
      `baseline mismatch in deterministic section(s): ${baselineMismatch.join(", ")}\n`,
    );
  }
  return report.pass && baselineMismatch === null ? 0 : 1;
}

if (isMain) {
  try {
    process.exit(await main());
  } catch (error) {
    process.stderr.write(`run: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }
}

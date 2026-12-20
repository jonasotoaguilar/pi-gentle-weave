# Content Quality evaluation harness

Evaluation harness for the Content Quality module (proposal sections 9.1–9.3, spec S12). This is
a measurement tool, not shipped package code: it is excluded from the package `files`, adds no
dependency, and runs on Node 22 ESM with no model calls and no network access.

## What it measures

`run.mjs` drives the real pipeline (`changesFromToolResult` / lexical scan / `classify` /
`detectFindings`, and `evaluateToolResult` for feedback-facing metrics) over the fixture corpus
in `tests/fixtures/content-quality/**` and reports:

- **Corpus metrics** — per-rule recall on `bad/` (every non-hunk fixture must yield exactly its
  expected rule), false positives on `good/` and `scope/` (any finding is a gate failure),
  expected outcomes on `ambiguous/` (silence under the profile/context each case calls for) and
  `hunks/` (exactly the expected rule set through the changes adapter), per-rule precision where
  definable (detected bad files over detected bad files plus false-positive files on
  `good/`+`scope/`; `null` when neither exists), classification counts per surface, and
  abstention coverage (unknown-language and unknown-anchor probes must yield zero messages;
  the `scope/` zero-finding rate is reported alongside).
- **Feedback cost** — median/max words and characters of rendered feedback messages across the
  bad corpus (one fresh session per file, through `evaluateToolResult`), and the maximum number
  of finding lines per message.
- **Latency** — median and p95 (nearest-rank) of `evaluateToolResult` over 100 iterations on one
  representative write event. Clearly labelled machine-dependent: excluded from the baseline
  comparison and from the gates.
- **Suppression simulation** — the same bad write three times in one session yields exactly one
  message; a changed (still-violating) text yields exactly one more.

Deterministic sections are reproducible run-to-run; the recorded `baseline.json` contains only
those sections (no timestamps, no latency numbers).

## Running it

```bash
node benchmarks/content-quality/run.mjs            # human-readable summary
node benchmarks/content-quality/run.mjs --json     # stable JSON report on stdout
```

Exit code is `0` when every gate passes, non-zero when a gate fails or a baseline comparison
mismatches. The library pipeline is TypeScript that Node's strip-only mode cannot load, so the
script re-executes itself once with `--experimental-transform-types` when started without it;
pass the flag yourself to skip the re-exec.

Recording and comparing a baseline (deterministic fields only):

```bash
node benchmarks/content-quality/run.mjs --write-baseline benchmarks/content-quality/baseline.json
node benchmarks/content-quality/run.mjs --baseline benchmarks/content-quality/baseline.json
```

`--baseline` exits non-zero and names the mismatching top-level deterministic sections.
`--corpus <dir>` overrides the fixture corpus location (used by tests to run a synthetic corpus
copy); the default is `tests/fixtures/content-quality`.

## Promotion gates

Gates mirror the proposal section 9.2 promotion path — no stricter thresholds are invented here:

| Gate                         | Rule                                                             | Source                           |
| ---------------------------- | ---------------------------------------------------------------- | -------------------------------- |
| `good-zero-findings`         | zero findings on `good/` (objective rules: 0 FP)                 | §9.1, §9.2                       |
| `scope-zero-findings`        | zero findings on `scope/`                                        | §9.1                             |
| `bad-exact-rule`             | each non-hunk `bad/` fixture yields exactly its expected rule(s) | §9.1                             |
| `ambiguous-expected-silence` | `ambiguous/` yields silence under its called-for profile/context | §9.1                             |
| `hunks-expected`             | each `hunks/` pair yields exactly its expected rules             | §9.1                             |
| `abstention-probes`          | unknown-language / unknown-anchor inputs yield zero messages     | §9.2 (abstention coverage)       |
| `suppression`                | 3 identical writes → 1 message; changed text → 1 more            | §9.2 (suppression effectiveness) |
| `feedback-budget`            | finding lines per message ≤ `maxFindingsPerToolCall`             | §6.3 budgets                     |

Per proposal §9.2, rules ship default-on only after corpus gates pass with thresholds recorded
next to the rule; objective rules first, suspect rules per surface as evidence accumulates,
preference rules never enabled by default. This harness reports the evidence; it does not change
any rule's default level. Latency carries no gate: it is machine-dependent noise, reported for
sanity only.

## D0–D3 agent-experiment protocol

The deterministic harness does **not** run agents. The stochastic comparison (proposal §9.3) is a
documented protocol executed by a human or agent runner, whose results are recorded as JSONL and
aggregated with `aggregate.mjs`.

**Arms** (same task, same isolated fixture copy, same model/settings otherwise):

| Arm | Skill   | Hooks (module) | Meaning                              |
| --- | ------- | -------------- | ------------------------------------ |
| D0  | absent  | off            | baseline: agent without intervention |
| D1  | present | disabled       | preventive skill only                |
| D2  | absent  | enabled        | corrective hooks only                |
| D3  | present | enabled        | both mechanisms                      |

**Tasks**: `tasks/` holds 4 representative implementation tasks — comments, docstrings, a
stale-docstring beside changed identifiers (hunk), and one mixed module task (comments and
docstrings only).
Each task file gives the prompt, fixture/setup notes (an isolated copy of a small seed repo the
runner materialises in a temp dir), the observable artifacts to inspect, and the criteria to
score. Two behaviours are scored
explicitly across the tasks: no TODO/FIXME/XXX/HACK markers remain in the final code, and a
comment left beside changed code is verified against it (the stale inline reminder). Tasks are derived from proposal §9.3; nothing is copied from outside sources.

**Pilot size**: at least 2 runs per arm per task. Report **medians and ranges only**; claim **no
significance** at that N. `aggregate.mjs` enforces this by construction — it prints no p-values
and includes the note "medians and ranges only; no significance is claimed at pilot N".

**Judging**: artifacts are scored with `rubric.md`, **blind to arm** (the judge never sees which
arm produced an artifact, and arm metadata is stripped before judging). Abstention is scored
positively: correctly not creating unnecessary content is a good outcome, not a missing one. A
separate **necessary-information-preserved** check confirms the final artifacts still carry every
fact the task required, so gains from deletion cannot hide information loss.

**Measured per run**: rubric scores per criterion (0–2), tokens in/out, turns, wall latency,
findings on the final artifacts, feedback usefulness (acted / left with reason / ignored),
necessary-info-preserved (boolean), and optionally abstention and false-positive observation
counts.

### Record schema (JSONL, one record per run)

```json
{
  "arm": "D3",
  "task": "01-comments",
  "run": 1,
  "tokensIn": 12000,
  "tokensOut": 900,
  "turns": 4,
  "latencyMs": 42000,
  "findings": 1,
  "rubric": {
    "addedFact": 2,
    "audienceFit": 2,
    "placement": 2,
    "noSessionNarration": 2,
    "correctness": 2
  },
  "feedback": { "acted": 1, "leftWithReason": 0, "ignored": 0 },
  "necessaryInfoPreserved": true,
  "abstentions": 1,
  "falsePositives": 0
}
```

Required fields: `arm` (`D0`–`D3`), `task` (non-empty string), `run` (positive integer),
`tokensIn`, `tokensOut`, `turns`, `latencyMs` (finite numbers ≥ 0), `findings` (integer ≥ 0),
`rubric` (the five criteria above, integers 0–2), `feedback` (`acted`, `leftWithReason`,
`ignored`, integers ≥ 0), `necessaryInfoPreserved` (boolean). Optional: `abstentions`,
`falsePositives` (integers ≥ 0, default 0).

### Aggregating recorded runs

```bash
node benchmarks/content-quality/aggregate.mjs records.jsonl
node benchmarks/content-quality/aggregate.mjs --json records.jsonl
cat records.jsonl | node benchmarks/content-quality/aggregate.mjs   # stdin also works
```

A whole-input JSON array is accepted in place of JSONL. Malformed records exit non-zero naming
the offending line and field. Output is per-arm `n`, medians/ranges for rubric total (and per
criterion), tokens, turns, latency and findings, necessary-info-preserved fraction,
abstention/false-positive observation totals, and feedback-usefulness fractions.

## Honest limits

- Stochastic agent runs are not executed by any script in this directory. They are recorded by a
  human/agent runner following the protocol above and aggregated by `aggregate.mjs`. No agent
  results are invented or recorded here.
- The deterministic corpus measures detector behaviour on fixtures, not agent behaviour on real
  tasks. Corpus gates passing is necessary, not sufficient, for promotion claims (§9.2).
- Latency numbers depend on the machine and on Node startup excluded/included boundaries; compare
  only on the same host, and never through the baseline.
- At pilot N (≥2 runs per arm per task) medians and ranges describe the sample; they support no
  significance or generalisation claim.
- Every rule in the catalog is covered by exactly one `bad/` fixture (CQ-DST-001 and
  CQ-COM-008 through the `hunks/` runner); see `perRule` in the JSON for per-rule
  recall/precision.

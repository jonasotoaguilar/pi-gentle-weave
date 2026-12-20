---
title: Content Quality — README
owner: TBD
sources:
  - lib/content-quality/**
  - extensions/pi-workspaces.ts
  - skills/content-quality/**
  - benchmarks/content-quality/**
verified: ad37ee9
status: current
---

# Content Quality

Advisory quality feedback on the code comments agents write during implementation tasks
(inline and block comments and docstrings/doc comments, in any language), plus a preventive
skill that teaches the editorial criteria before the comment is written. The module never
blocks, never rewrites content and never calls a model; the agent decides whether to act on
a finding. Strings are never evaluated: the lexer only masks them so comment tokens inside
strings do not count, and Python docstring strings are the one string form that becomes a
docstring item.

Design rationale and evidence live in the proposal (`docs/research/content-quality-proposal.md`,
local-only reference); this document describes what the implemented module does.

## Components (C4 level 3)

```mermaid
flowchart TB
    skill["skills/content-quality/SKILL.md<br/>principles + one decision gate"] --> refs["references/comments-and-docstrings.md<br/>the single reference"]
    event["tool_result event<br/>write · edit · multiedit · apply_patch · patch · str_replace"] --> wiring["extensions/pi-workspaces.ts<br/>applyContentQualityFeedback (fail-open)"]
    wiring --> run["lib/content-quality/run.ts<br/>evaluateToolResult"]
    run --> changes["extract/changes.ts<br/>changed hunks"]
    changes --> extract["extract/lexer (string masking)<br/>classify/surface · exclusions"]
    extract --> items["ContentItem[]<br/>comment/docstring + context + confidence"]
    items --> detect["detect/registry.ts<br/>10 rule-bound detectors"]
    catalog["policy/catalog.ts<br/>rule descriptors, messages, params"] --> detect
    catalog --> compose["feedback/compose.ts"]
    detect --> feedback["feedback/state.ts<br/>suppression keys + budgets"]
    feedback --> compose
    compose --> steer["host.sendMessage steer<br/>pi-workspaces.content-quality"]
    deps["host-deps.ts<br/>cwd-confined fs deps (fileExists/readFile)"] --> run
```

## Surfaces and rules

Content is classified structurally (attachment, path, declaration above) before any rule
runs; unknown languages, Markdown files and non-comment strings yield no items, so
abstention is the default.

| Surface | Subtypes | Rules (`objective` · `suspect`) |
|---|---|---|
| `comment` | header, leading, trailing, block | CQ-COM-001/002 (objective), CQ-COM-003/004/005/006/007 (suspect) |
| `docstring` | attached declaration docs, Python docstrings | CQ-DST-001/002/003 (suspect) |

The catalog (`lib/content-quality/policy/catalog.ts`) is the single source of truth for rule
ids, kind, evidence tier, default level, fix direction, feedback templates and detector
parameters. Every rule carries an evidence tier (`experimental`, `guidance` or `editorial`):
supported tiers cite their exact source in the catalog rationale, and editorial rules state
their own operationalization without presenting thresholds as sourced values. Excluded paths
(licenses, generated, vendored, lockfiles, minified, snapshots, i18n catalogs) and directive
comments are built-in data merged with `contentQuality.exclusions`.

Out of scope, by design: project documentation (README, ADR, guides) is owned by the
repository's `architecture-docs` skill; user-facing copy and error text, CLI conventions and
agent-facing text are project-specific. The removed material and its audit verdicts are
preserved in [deferred-scopes.md](deferred-scopes.md).

## Feedback loop

- **Where:** the existing `tool_result` handler, before the primary-only early return, so Worker
  child sessions receive feedback too. Successful write-family calls only; error results,
  unsupported tools and `codemode` stay silent.
- **Delivery:** `host.sendMessage({customType: "pi-workspaces.content-quality", display: true},
  {deliverAs: "steer"})`, at most one message per tool call. The tool result is never modified.
- **Message:** header, one line per finding (`- file:L12 (CQ-COM-004): …` rendered from the catalog
  templates, clamped to ≤60 words per line), footer with the explicit keep-it escape hatch.
- **Ordering and caps:** objective before suspect (CQ-DST-001 first among suspects),
  `maxFindingsPerToolCall` (3) and `maxFindingsPerSession` (12); excess dropped.
- **Suppression:** key over rule, surface, file, normalized source text, match and evidence; a
  repeated identical finding stays silent for the session, a changed text or match reports again.
  State is in memory only and resets on `session_compact`; the debug log stays payload-free.
- **Fail-open:** any extraction, detection, deps or delivery error produces no message and leaves the
  tool result untouched.
- **Incremental:** only the changed hunk is evaluated; `maxContentBytesPerCall` (64 KiB) skips
  oversized calls whole, never truncating content.

## Preventive skill

`skills/content-quality/SKILL.md` carries the principles as imperatives, project-convention
precedence and a single decision gate into one reference
(`references/comments-and-docstrings.md`: placement, added-fact test, comment-style
modalities, per-language doc conventions, surface checklist, and a "Sources and tiers"
section with the exact citation URLs). No `hooks/triggers.json`: the skill is model-invoked
through its description and the corrective layer is the hook module. A parity test keeps
every catalog rule id in the one reference and its checklist.

## Configuration

`piWorkspaces.contentQuality` — `enabled`, `surfaces` (`comment`, `docstring`), `rules`,
`terminology`, `exclusions`, `maxFindingsPerToolCall`, `maxFindingsPerSession`,
`maxContentBytesPerCall`; every key and default is listed in
[configuration](../../configuration.md). Unknown rule ids and invalid values are ignored per
layer.

## Evaluation

`benchmarks/content-quality/run.mjs` drives the real pipeline over
`tests/fixtures/content-quality` (good, bad, ambiguous, hunks, scope) and enforces the
promotion gates (zero false positives on good/scope, exact expected findings per bad
fixture, hunk expectations, abstention), plus feedback cost, suppression and latency
sections; `baseline.json` records the deterministic baseline. `aggregate.mjs`, `rubric.md`
and `tasks/` (comments, docstrings, stale-docstring hunk, mixed comments-only task) define
the D0–D3 agent-experiment protocol (baseline, skill only, hooks only, both) with blind 0–2
scoring and medians/ranges only. See `benchmarks/content-quality/README.md`.

## Limits and deferred work

- **`codemode` nested tool events** are unverified in Pi 1.10; top-level `codemode` calls return no
  hunks until a spike confirms nested visibility.
- **Deferred scopes:** user-facing text, CLI text specifics, agent-facing text and project
  docs are not implemented; see [deferred-scopes.md](deferred-scopes.md) for the preserved
  audit verdicts and citations. The semantic evaluator interface is not implemented.
- **Patch tools:** `apply_patch`/`patch` are parsed from patch-text inputs (unified diff and
  `*** Begin Patch`/`*** End Patch`); a truncated patch text fails open with no hunks.
- **Lexer edges:** the scanner is profile-driven, not a parser; unsupported constructs are documented
  in `extract/lexer.ts` and unknown languages are skipped. Markdown files yield no items.
- **D0–D3 agent runs** are a documented protocol plus aggregation, not automated model runs.

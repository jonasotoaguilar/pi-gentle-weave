---
title: Content Quality — README
owner: TBD
sources:
  - lib/content-quality/**
  - lib/content-quality-panel.ts
  - extensions/pi-workspaces.ts
  - skills/content-quality/**
  - benchmarks/content-quality/**
verified: 970854d
status: current
---

# Content Quality

Advisory quality feedback on the code comments agents write during implementation tasks
(inline and block comments and docstrings/doc comments, in any language), a codemode
repo-wide audit tool (`comments_audit`, see "Repo-wide audit" below), plus a preventive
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
    skill["skills/content-quality/SKILL.md<br/>single-file rules + decision gates"]
    event["tool_result event<br/>write · edit · multiedit · apply_patch · patch · str_replace"] --> wiring["extensions/pi-workspaces.ts<br/>applyContentQualityFeedback (fail-open)"]
    wiring --> run["lib/content-quality/run.ts<br/>evaluateToolResult"]
    run --> changes["extract/changes.ts<br/>changed hunks"]
    changes --> extract["extract/lexer (string masking)<br/>classify/surface · exclusions"]
    extract --> items["ContentItem[]<br/>comment/docstring + context + confidence"]
    items --> detect["detect/registry.ts<br/>13 rule-bound detectors"]
    catalog["policy/catalog.ts<br/>rule descriptors, messages, params"] --> detect
    catalog --> compose["feedback/compose.ts"]
    detect --> feedback["feedback/state.ts<br/>suppression keys + budgets"]
    feedback --> compose
    compose --> steer["host.sendMessage steer<br/>pi-workspaces.content-quality"]
    deps["host-deps.ts<br/>cwd-confined fs deps (fileExists/readFile)"] --> run
    auditTool["tools.comments_audit (codemode)<br/>audit-tool.ts · audit-fs.ts"] --> audit["audit.ts<br/>runCommentAudit + density"]
    audit --> detect
    audit --> report[".pi/comments/audit.md<br/>dated, commit-stamped report"]
```

## Surfaces and rules

Content is classified structurally (attachment, path, declaration above) before any rule
runs; unknown languages, Markdown files and non-comment strings yield no items, so
abstention is the default.

| Surface | Subtypes | Rules (`objective` · `suspect`) |
|---|---|---|
| `comment` | header, leading, trailing, block, directive | CQ-COM-001/002/003 (objective), CQ-COM-004/005/006/007/008/009/010/011 (suspect) |
| `docstring` | attached declaration docs, Python docstrings | CQ-DST-001/003 (suspect) |

The catalog (`lib/content-quality/policy/catalog.ts`) is the single source of truth for rule
ids, kind, evidence tier, per-rule severity, fix direction, feedback templates and detector
parameters. Severity is LSP/VSCode-style (`error` | `warning` | `info`; Hint unused) and is
orthogonal to `kind` (objective/suspect/preference, epistemic) and to enablement
(`contentQuality.rules` `"on"`/`"off"` overrides, default `"on"`; a disabled surface forces
its rules `"off"`). Current mapping: `error` → CQ-COM-001, CQ-COM-003; `warning` →
CQ-COM-002, CQ-COM-004, CQ-COM-005, CQ-COM-006, CQ-COM-007, CQ-COM-009, CQ-COM-010,
CQ-COM-011, CQ-DST-001,
CQ-DST-003;
`info` → CQ-COM-008 (the stale-inline reminder: a comment left unchanged beside changed
code in its symbol — verify it still matches). `CQ-DST-002` (docstrings keeping the
sections sibling declarations use) is retired and removed from the catalog; `CQ-DST-001`
and `CQ-DST-003` keep their ids. CQ-COM-003 is now objective/editorial: any
TODO/FIXME/XXX/HACK marker in a comment is flagged (no issue-reference requirement) and
the fix asks to do the work or track it in an issue and remove the marker. CQ-COM-006
also flags fragile path references in comments that `fileExists` cannot find (resolved
relative to the comment's file directory). CQ-COM-009 (suspect/editorial, warning) flags
ODD planning ids (`(S5)`, `ODD T3`) and PRD section references (`PRD 4.5.1`) cited inline;
the `ODD T#` shape moved there from CQ-COM-005, which keeps session narration only.
CQ-COM-005 also flags change narration with identifier arrows (`old -> new`) when a change verb
sits within 60 chars before the arrow; bare data-flow arrows never fire. CQ-COM-010
(suspect/editorial, warning) flags future-intent placeholder comments that describe deferred
work instead of current behavior. Directive (machine-handled) comments are emitted as
`comment` items with subtype `directive`, never docstrings, and only CQ-COM-011 reads them:
it flags check suppressions (`eslint-disable`, `noqa`, `@ts-expect-error`, …) that state no
reason beyond rule codes.
In feedback the label means: `error` = a concrete defect to fix, `warning` = a probable
issue to check, `info` = a heads-up or reminder. Every rule carries an evidence tier (`experimental`, `guidance` or `editorial`):
supported tiers cite their exact source in the catalog rationale, and editorial rules state
their own operationalization without presenting thresholds as sourced values. Excluded paths
(licenses, generated, vendored, lockfiles, minified, snapshots, fixtures, test files and test
roots, build/coverage/tool output dirs, i18n catalogs) and directive
comments are built-in data merged with `contentQuality.exclusions`.

Research notes (T11b): CQ-COM-004 adds Tsvetkov & Kipnis 2026 (generated comments
restating inferable code do not beat controls and pay token cost); CQ-DST-001 adds
ASE 2026 "When Comments Mislead" and Kang 2024 (~1/5 of generated comments demonstrably
inaccurate); CQ-COM-005 stays editorial practitioner practice; CQ-COM-006 adds
practitioner path-rot (stale path references are read as fact); CQ-COM-008 is a fresh
editorial info rule backed by the same stale-comment evidence. Thresholds stay labelled
calibrated/editorial. Catalog message templates are short LLM-facing sentences (≤~22
words rendered, placeholders only where needed), e.g. `- error L3
Deferred-work marker in a comment: TODO. Do the work, or track it in an issue and
remove the marker.` and `- info L1 Comment unchanged beside changed code
in symbol "fetchWithRetry" comment at L1: verify it still matches. Update or remove
it if stale.`

## Feedback loop

- **Where:** the existing `tool_result` handler, before the primary-only early return, so Worker
  child sessions receive feedback too. Successful write-family calls only; error results,
  unsupported tools and the top-level `codemode` event stay silent. Edits a codemode script
  makes through nested `edit`/`write` calls arrive as their own `tool_result` events (carrying
  `parentToolCallId`) and get the same feedback; `bash`-mediated writes inside a script expose
  no old/new text and are not observed.
- **Delivery:** `host.sendMessage({customType: "pi-workspaces.content-quality", display: false},
  {deliverAs: "steer"})`, at most one message per tool call. The feedback is for the agent, not
  the human, so it is never painted in the UI. The tool result is never modified.
- **Message:** short header (`Comments — advisory, keep what applies.` — the non-blocking
  escape hatch, stated once; no footer, no reply requested), then one line per finding on the
  next line (no blank line): `- <severity> L<line> <message>` (e.g. `- warning L12 …`); the
  edited file is implicit because the message is delivered right after that file's edit, and
  the path is added back (`- <severity> <file>:L<line> …`) only when one message covers
  findings from more than one file (a multi-file patch). Rendered
  from the catalog templates and clamped to ≤60 words per line. Rule ids are deliberately
  absent from the rendered message (the reader is an LLM agent; ids stay in findings, tests
  and skill docs for traceability), so each message stays token-frugal.
- **Ordering and caps:** severity `error` before `warning` before `info` (CQ-DST-001 first
  within `warning`; then file, line, catalog order inside a severity),
  `maxFindingsPerToolCall` (3) and `maxFindingsPerSession` (12); excess dropped.
- **Suppression:** key over rule, surface, file, normalized source text, match and evidence; a
  repeated identical finding stays silent for the session, a changed text or match reports again.
  State is in memory only and resets on `session_compact`; the debug log stays payload-free.
- **Fail-open:** any extraction, detection, deps or delivery error produces no message and leaves the
  tool result untouched.
- **Incremental:** `maxContentBytesPerCall` (64 KiB) skips oversized calls whole, never
  truncating content. What a call evaluates is symbol-aware (below), not just the hunk text.

## Hooks toggle (`/content-quality`, T13)

Only the automatic hooks above are switchable; the preventive skill stays in the catalog and
`tools.comments_audit` runs regardless of `contentQuality.enabled` (it builds an active
profile; only the package master switch `piWorkspaces.enabled=false` disables it,
`lib/content-quality/audit-tool.ts`):

| Layer | Source | Effect |
|---|---|---|
| 1 | Built-in default (`defaultContentQualityConfig.enabled: false`) | Hooks off |
| 2 | Global user settings (`piWorkspaces.contentQuality.enabled`) | On for every project |
| 3 | Project settings (same key) | Overrides the global value |
| 4 | User-wide default file (`<agent dir>/pi-workspaces-content-quality.json`, `PI_WORKSPACES_CONTENT_QUALITY_FILE` overrides the path) | On or off for every repository without a marker; default off when absent |
| 5 | Per-repo marker (`/content-quality on` / `off`) | Overrides every layer below in both directions |

Resolution is `lib/content-quality/toggle.ts:effectiveHooksEnabled`: marker `on` → enabled,
marker `off` → disabled, no marker (`never`) → the user-wide default file when present, else
the resolved config value. Clearing the marker (`reset`, panel `x`) falls back to the
user-wide default or config. The marker is one managed comment line
(`# pi-workspaces content-quality: on|off`) in the repository's **common** git `info/exclude`
(`resolveCommonExcludePath` via `git rev-parse --git-common-dir`), so linked worktrees share
it, it is never tracked (never a `.gitignore`, never a global excludes file), and outside a
git repository every form fails readably without writing. `/content-quality` with no
args (or whitespace) opens the `Content quality` selector panel
(`lib/content-quality-panel.ts`, mounted by `lib/commands.ts:runContentQuality`) in
Pi's input slot, mirroring `/odd-tracked` exactly: a rounded border frame with the
title and `esc`, a `hooks:` status row plus a muted `source:` detail row, both options
(`Enable`/`Disable comment quality hooks for this repository`) with the focused one
on a `▸` band, and the legend `↑↓ navigate · enter project · d global default · x clear override · esc cancel` (`↑↓`/`j`/`k` move,
`enter` writes the per-repo marker, `d` stores the focused option as the user-wide default,
`x` clears the per-repo marker, `esc`/`ctrl+c` cancel with no effect); `on`, `off`, `reset`,
`global on|off` and `status` remain direct text modes, and a host without `ui.custom` falls
back to the text status notice. It is registered in `lib/commands.ts` with `/odd-tracked`'s notice
conventions; the extension caches the effective state per session
(`extensions/pi-workspaces.ts`, resolved at `session_start` and updated by the command, so a
mid-session toggle applies to the next write with no restart and no per-tool-result git spawn;
child sessions resolve the same marker for their worktree cwd through the common dir).
`applyContentQualityFeedback` gates on that effective state, not on
`config.contentQuality.enabled` alone.

## Symbol ownership and change selection (T10)

The unit of selection is the relation comment -> owner, computed by
`lib/content-quality/extract/symbols.ts:scanSymbols` from the language profile (lexical,
no parser): a `SymbolUnit` carries its declaration range plus `attachedComments` (leading/
doc blocks immediately above the declaration, decorators skipped) and `bodyComments`
(comments wholly inside the range, innermost symbol wins, multi-line spans owned whole);
every other comment (headers, module docs such as Rust `//!`, standalone comments between
top-level symbols) is a file-level comment. Each `ContentItem` records this as
`context.owner` (`{kind: "symbol", name, declStartLine}` or `{kind: "file"}`), and the
classifier reuses the same index (`detectDeclaration` now lives in `symbols.ts`).
Declaration ranges end by the profile's `symbolEndStrategy`: brace matching on masked text
(C-like/JS/TS/Java/C#/Kotlin/Swift/Go/Rust/PHP/Dart/Scala/Zig/HCL/Nix/ObjC/CSS), Python
indent, `end`-keyword nesting (Ruby/Lua/Elixir/Julia), or a conservative declaration-line
fallback (multi-line declaration until a blank/dedented line) when no end can be determined.

`lib/content-quality/run.ts:evaluateToolResult` selects per tool:

| Tool | Evaluated |
|---|---|
| `write` | The whole file (all comment items; no owner filter). |
| `edit` / `multiedit` / `str_replace` | Comments intersecting the located hunk (direct comment edits always count), all comments owned by symbols whose declaration/body overlaps the hunk span in the post-edit file (`deps.readFile`, 256 KiB bound), and the file's file-level comments. Unaffected symbols' comments are not evaluated. |
| `apply_patch` / `patch` | The same selection when an added-line fragment is located in the post-edit file; otherwise fragment-only comments (documented boundary). |

Fallback: when the post-edit file cannot be read or the `newText`/added fragment is not
found verbatim, only the comments extracted from the hunk fragment are evaluated — owners
are never guessed. Feedback stays one message per tool call with budgets, dedupe and
session suppression unchanged. CQ-DST-001 is symbol-aware: an edit that changes code
identifiers inside a symbol whose attached docstring (post-edit file, passed via
`DetectContext.fileTexts`) is unchanged and mentions none of the changed names is flagged
even when the docstring lies outside the hunk. CQ-COM-008 uses the same symbol
model for inline/block comments: a symbol-owned comment left byte-identical beside
changed non-comment code (and not itself changed or moved) draws an info reminder to
verify it still matches, unless CQ-DST-001 already flagged that location.

## Repo-wide audit (`comments_audit`, T12)

`tools.comments_audit` (registered in `extensions/pi-workspaces.ts` with
`exposure: "codemode"`, definition in `lib/content-quality/audit-tool.ts:commentsAuditToolDefinition`)
sweeps every code file in the workspace and writes a dated Markdown report
(default `.pi/comments/audit.md`, gitignored; optional `path`/`out` parameters,
both confined inside the workspace root, plus an optional git `base` ref). With `base`,
only files changed relative to that ref (working tree plus untracked files) are scanned
and the hunk-only rules are evaluated from the diff. Inside a git repository the walk leaves out files
`.gitignore` excludes (a tracked file matching the ignore rules stays listed, as in git) and
fails open to the unfiltered walk outside git. It is advisory only: it never edits
code, never blocks, and never throws — an escaping `path`/`out` or any internal error returns
a short text instead. It is not gated by `piWorkspaces.contentQuality.enabled` (T13): the
toggle silences only the automatic hooks, so the audit runs (active profile; see
"Hooks toggle" above) — but the package master switch `piWorkspaces.enabled=false`
disables it entirely and nothing is written. The tool result carries only a compact summary (totals by severity,
density-finding counts, top 5 files by findings, the report path) built by
`lib/content-quality/audit.ts:summarizeAudit`, so the agent reads the report
selectively rather than flooding its context.

- **Pure core** (`lib/content-quality/audit.ts:runCommentAudit`, no I/O): candidates arrive
  as `{file, text}` pairs or paths read through the deps callbacks. Each file with a
  language profile is lexed and classified whole-file (the same selection `write` uses)
  and evaluated with `detectFindings`. File-scope rules run
  (CQ-COM-001..007, CQ-COM-009..011, CQ-DST-003, honouring `contentQuality.rules`).
  Without a base ref no hunks reach the detectors: the hunk-only rules CQ-COM-008 and
  CQ-DST-001 are forced off and listed in the report as not evaluated (edit-time only),
  because they compare comments against changed code. With `base`, the diff hunks are
  passed through (filtered to scanned files) and both hunk rules run instead. Files are
  skipped (and counted) when profile-excluded, generated (marker in the first lines),
  without a language profile, unreadable, or over 256 KiB; at most 2000 files are
  scanned and at most 500 findings listed, both with truncation notes.
- **Filesystem/git adapter** (`lib/content-quality/audit-fs.ts`):
  `collectAuditFiles` walks deterministically (sorted entries, skip dirs `.git`,
  `node_modules`, `dist`, `build`, `coverage`, `.pi`, `.pi-worktrees`, `vendor`,
  `third_party`, `target`, `.next`, `out`, `.turbo`; symlinked directories are never
  descended and escaping symlinks are skipped through realpath, like
  `lib/content-quality/host-deps.ts`). `gitMetadata` stamps the report from
  `git rev-parse HEAD`, `git rev-parse --abbrev-ref HEAD` and `git status --porcelain`
  with a short timeout, failing open to `unknown`/`clean` outside a repository.
  With `base`, the ref is validated via `git rev-parse --verify <base>^{commit}`
  (invalid refs return a short error before any report is written), changed files come
  from `git diff --name-only <base>` union untracked `git ls-files --others
  --exclude-standard` intersected with the collected files, and hunks are parsed from
  `git diff --unified=20 <base>` (context+added / context+removed; binary diffs skipped).
  `writeAuditReport` creates the directory and publishes atomically (temp file + rename).
- **Report** (`lib/content-quality/audit.ts:formatAuditReport`): header with ISO date,
  commit + branch + dirty/clean, an optional `Base: <ref>` line in diff mode, files
  scanned/skipped, rules evaluated and not evaluated, totals by severity and a per-rule count table; then a per-file density
  table; then findings grouped by file as `- L<line> <severity> <RULE-ID> <message>`
  (rule ids appear in the report for traceability, unlike the token-frugal agent
  feedback message). Over 300 files with code lines, the density table keeps only the
  top 50 by density and notes the omission.

### Comment density metric (audit-only)

Per scanned file, `lib/content-quality/audit.ts:computeCommentDensity` reports
`total` (all physical lines), `code` (non-blank lines containing code — a trailing
inline comment still counts as code), `comment` (non-blank comment-only lines from
comments plus Python/Julia/Elixir docstring strings; blank lines inside block
comments and delimiter-only lines never count), `doc` (the doc-comment/docstring
subset of `comment`, for transparency) and
`density% = comment / (comment + code) * 100`, rounded to one decimal.
Directive-comment lines (catalog directive prefixes), license/copyright header
lines (a comment in the first lines carrying license/copyright/SPDX/MIT/Apache-style
markers) and generated files are excluded from both sides; a zero denominator
reports 0%.

Density findings use the audit-only id `CQ-AUDIT-DENSITY` (not a catalog rule and
not part of skill rule parity), are labelled convention-calibrated advisory, and
only fire at 50+ code lines: `>= 50%` → `warning` ("more comment lines than code"),
`40% <= density < 50%` → `info` (review whether every comment adds non-obvious
value). Evidence basis (T12 research, L43): the share formula follows SonarQube's
`comment_lines_density`; 20% is the OSS observed mean in Arafat & Riehle (mean
18.67%, SD 10.88) and mean + 2SD ≈ 40.4% motivates the info band; NDepend calls
>40% "overly commented" by convention; and >=50% undisputedly means more comment
lines than code. No upper threshold is outcome-validated, so a density finding is
a review prompt, never a defect claim.

## Preventive skill

`skills/content-quality/SKILL.md` is the whole skill: a single compact, self-contained file written
for an LLM reader (imperative hard rules, decision gates, per-language doc conventions, execution
steps, output contract and the repo-wide audit entry point). It is the only skill file the agent
loads; the rule evidence and citations live out of the agent context in
[sources.md](sources.md). `hooks/triggers.json` ships a `readFirst` gate: `comments_audit` is
refused until the skill is read. A parity test keeps every catalog rule represented in the skill.

## Configuration

`piWorkspaces.contentQuality` — `enabled` (default `false`: hooks opt-in, see "Hooks toggle"
above), `surfaces` (`comment`, `docstring`), `rules`,
`exclusions`, `maxFindingsPerToolCall`, `maxFindingsPerSession`,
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

- **`codemode` writes:** nested `edit`/`write` tool events are reviewed like direct calls;
  the top-level `codemode` call itself has no hunks, and `bash`-mediated writes (for example
  `sed -i` or heredoc redirects) inside a script are not visible to `tool_result` feedback.
- **Deferred scopes:** user-facing text, CLI text specifics, agent-facing text and project
  docs are not implemented; see [deferred-scopes.md](deferred-scopes.md) for the preserved
  audit verdicts and citations. The semantic evaluator interface is not implemented.
- **Patch tools:** `apply_patch`/`patch` are parsed from patch-text inputs (unified diff and
  `*** Begin Patch`/`*** End Patch`); a truncated patch text fails open with no hunks, and an
  added fragment that cannot be located in the post-edit file falls back to fragment-only
  evaluation (see Symbol ownership above).
- **Lexer edges:** the scanner is profile-driven, not a parser; unsupported constructs are documented
  in `extract/lexer.ts` and unknown languages are skipped. Markdown files yield no items.
- **D0–D3 agent runs** are a documented protocol plus aggregation, not automated model runs.

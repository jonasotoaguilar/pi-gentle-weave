# Chained PR labels silence, chain-context PR numbers, PR body order and mandatory checks

Feature: `chained-pr-labels-body-checks`. Branch `feat/workspace-autorecover-chained-pr-fixes`, base `main` (`3ef024f`).

## Specs

- **S1** — Labels stay silent best-effort in the codemode tool output: no "skipped labels: N", no per-skill skipped label lines, no `skippedLabels` in details, no `[label]` suffix; the tool reports only creation status + chain PRs. Add base GitHub label mapping on top of the conventional commit type: `feat -> enhancement`, `perf -> enhancement`, `fix -> bug`, `docs -> documentation` (repo default labels). User: "Labels: codemode tool output must NOT report labels skipped/matched (no "skipped labels: N", no per-skill skipped label lines, no skippedLabels in details, no [label] suffix?) — tool only reports creation status + chain PRs; labels stay silent best-effort. Add base GitHub label mapping: feat -> enhancement, perf -> enhancement, fix -> bug, docs -> documentation (repo default labels)."
- **S2** — Chain Context table: `Depends on` and `Follow-up` columns show `#<PR>` tags (e.g. `#94`) not branch names; a final pass runs after all PRs exist (publish second pass + refresh) and uses `layer.prNumber`. User: "Chain Context table: Depends on and Follow-up must show "#PR" tags (e.g. #94) not branch names; final pass after all PRs exist (publish second pass and refresh). Ensure layer.prNumber is used."
- **S3** — PR body composition: repo checklist sections (`Type`, `Test plan`) must be at the VERY END, after the generated Chain Context/Overview block, never between base What/How and the generated block; auto-mark the repo `Type` checkbox from the layer commit type (`markTypeCheckbox`); remove random undesigned sections `## This layer`, `## Scope`, `## Review notes` and check the tracker `## Layers` extra section. User: "PR body composition (lib/chained-pr/body.ts): repo checklist sections (Type, Test plan) must be at the VERY END after generated Chain Context/Overview block, not between base What/How and generated block; auto-mark repo Type checkbox from the layer commit type (markTypeCheckbox); random sections never designed must be removed: "## This layer", "## Scope", "## Review notes" (and check tracker "## Layers" extra section)."
- **S4** — `checks` input is mandatory when the repo template has checklist sections: publish preflight fails with a clear error if `checks` is omitted while checklist sections exist (previously `{branch,strategy}` succeeded); if no checklist sections, no checks accepted; unknown items validated. User: "checks input must be MANDATORY when repo template has checklist sections: publish preflight must fail with clear error if checks omitted while repo checklist sections exist (currently optional; tool call {branch,strategy} succeeded with no checks). If no checklist sections, no checks accepted. Validate unknown items."
- **S5** — `skills/chained-pr/SKILL.md` updated for mandatory checks and wording, staying <= 4000 bytes. User: "SKILL.md updates for mandatory checks and wording; keep <=4000 bytes."
- **S6** — Tests updated/added in `tests/core/chained-pr/{labels,body,publish,refresh}.test.ts`, `tests/pi/chained-pr-tool.test.ts`, plus a real smoke fixture verifying actual rendered PR body order/marked boxes and the tool output string. User: "Tests: update/add tests in tests/core/chained-pr/{labels,body,publish,refresh,labels}.test.ts, tests/pi/chained-pr-tool.test.ts, plus workspace tests (guard/runtime/odd-route/hidden/prompt). MUST verify actual rendered PR body order/marked boxes and tool output string via tests/real smoke fixture; previous verification missed these."

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Labels module mapping + silent tool output (remove skipped labels from output/details/suffix) | S1 | inline | |
| T2 | Chain Context `#PR` tags + second pass using `layer.prNumber` in publish and refresh | S2 | inline | |
| T3 | Body composition: checklists at end after generated block, Type auto-mark, drop undesigned sections, tracker Layers | S3 | inline | |
| T4 | Mandatory `checks` preflight validation and no-checks acceptance rules | S4 | inline | |
| T5 | `skills/chained-pr/SKILL.md` update (mandatory checks wording, <=4000 bytes) | S5 | inline | |
| T6 | Tests for labels, body render/order, publish/refresh, tool output, smoke fixture | S6 | inline | |

## Log

- **L1** (user handoff): "2) Chained PR bugs found on PR #93:
- Labels: codemode tool output must NOT report labels skipped/matched (no "skipped labels: N", no per-skill skipped label lines, no skippedLabels in details, no [label] suffix?) — tool only reports creation status + chain PRs; labels stay silent best-effort. Add base GitHub label mapping: feat -> enhancement, perf -> enhancement, fix -> bug, docs -> documentation (repo default labels).
- Chain Context table: Depends on and Follow-up must show "#PR" tags (e.g. #94) not branch names; final pass after all PRs exist (publish second pass and refresh). Ensure layer.prNumber is used.
- PR body composition (lib/chained-pr/body.ts): repo checklist sections (Type, Test plan) must be at the VERY END after generated Chain Context/Overview block, not between base What/How and generated block; auto-mark repo Type checkbox from the layer commit type (markTypeCheckbox); random sections never designed must be removed: "## This layer", "## Scope", "## Review notes" (and check tracker "## Layers" extra section).
- checks input must be MANDATORY when repo template has checklist sections: publish preflight must fail with clear error if checks omitted while repo checklist sections exist (currently optional; tool call {branch,strategy} succeeded with no checks). If no checklist sections, no checks accepted. Validate unknown items.
- SKILL.md updates for mandatory checks and wording; keep <=4000 bytes.
- Tests: update/add tests in tests/core/chained-pr/{labels,body,publish,refresh,labels}.test.ts, tests/pi/chained-pr-tool.test.ts, plus workspace tests (guard/runtime/odd-route/hidden/prompt). MUST verify actual rendered PR body order/marked boxes and tool output string via tests/real smoke fixture; previous verification missed these.
Known useful context: temp clone /tmp/pi-fixes had only 2 partial edits (labels.ts enhancement added; publish.ts format output skipped labels removed) — ignore/recreate. No pushes for this fix."
- **L2** (user): "Start a new ODD/worktree here and implement ALL fixes below; user asked for real verification before delivery."

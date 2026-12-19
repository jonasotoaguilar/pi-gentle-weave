# Backfill real commit evidence in stale in-main ODD task tables

Feature: `odd-task-evidence-backfill`. Branch `feat/shared-odd-worktrees`, base `main` (`e1bab2b`).

## Specs

- **S1** — Docs already merged in `origin/main` whose Tasks tables still carry placeholder Commit cells (`this branch`, `docs commit of this PR`, numeric placeholders, `evidence in Log`) are backfilled with the REAL commit SHA that delivered each task (verified ancestor of `origin/main`). After the update the strict detector reports those docs finished. User: "[Image#32] muchos que pone inline o this branch task nose como los cierra, como que no los edita luego, pero si lo hace, ahi nose como detectar cuando estan listos o hechos" and "revisa todos lo odd, ve si estan implementados o no, para ver si si quedaron listo".
- **S2** — No false completion: docs still undecided/unimplemented (e.g. `panel-scope-and-guard`) keep their pending rows; the 5 docs only on the uncommitted current branch stay pending until their commits/merge exist. `inline` is a Route value, not commit evidence; the real SHA (or explicit terminal Status) is required. Legacy docs verified complete with existing SHAs stay finished.
- **S3** — Real SHAs verified with `git merge-base --is-ancestor <sha> origin/main` before writing (the old local pre-stack SHAs are NOT ancestors; use the merged SHAs: skills `928d427`, workspace tags `44ffdc3`, counter `4363897`, merge-cycle `ef7e441`/`266a0cd`, delegation `1b59730`/`bca25ad`/`566effb`, odd evidence `38e8097`, odd-panel origin `fd75698`, per-ODD rows `85b5581`, docs evidence `ed4624d`, merge-cycle auto-refresh `4cca7ca`, older merged PR commits `ff00a0b`/`3dbb50f`/`fade01f`/`cc1dff5`/`781cd15`/`3548f384`/`99c151b`). Do not invent SHAs; verify each doc's Log/description matches the mapped commit.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Verify ancestor SHAs and backfill 14 stale in-main odd/tasks docs preserving panel-scope-and-guard pending and leaving uncommitted worktree docs pending | S1-S3 | worker | this branch |

## Log

- **L1** (user): "[Image#32] muchos que pone inline o this branch task nose como los cierra, como que no los edita luego, pero si lo hace, ahi nose como detectar cuando estan listos o hechos"
- **L2** (audit): 15 non-finished in origin/main: 14 are stale docs whose code is merged (placeholder Commit cells); only `panel-scope-and-guard` is genuinely undecided (4/16). Old local pre-stack SHAs are not ancestors of origin/main; actual merged SHAs from the stack graph must be used and verified with `git merge-base --is-ancestor`.
- **L3** (evidence): every SHA written verified with `git merge-base --is-ancestor <sha> origin/main` (all 20 OK: `928d427`, `44ffdc3`, `4363897`, `ef7e441`, `266a0cd`, `1b59730`, `bca25ad`, `566effb`, `38e8097`, `fd75698`, `85b5581`, `ed4624d`, `4cca7ca`, `ff00a0b`, `3dbb50f`, `fade01f`, `cc1dff5`, `781cd15`, `3548f384`, `99c151b`). Backfilled the 14 stale in-main docs' Tasks Commit cells with those real merged SHAs; `parseOddTaskFile` now reports each finished (done===total): skills-panel-ux-pass 5/5, workspace-tags-and-close-field 1/1, odd-task-counter-shared 1/1, auto-close-merged-worktrees 3/3, worker-integration-empty-detection 3/3, odd-finished-detector-and-listing 3/3, workspace-panel-current-worktree 2/2, legend-altern-first 1/1, odd-panel-origin-in-preview 2/2, merge-cycle-auto-refresh 1/1, skills-panel-design-pass 5/5, skill-hook-visibility 1/1, skill-hooks-compact-reset 1/1, guard-primary-only 3/3 (was 2/3). `panel-scope-and-guard` untouched at 4/16; the uncommitted-branch docs (including this one, T1 still `this branch`) remain pending. Multi-SHA cells where a row spans deliverers: skills-panel-ux-pass T4 `928d427, 44ffdc3`; odd-finished-detector-and-listing T2 `38e8097, 85b5581`; skills-panel-design-pass T3 `cc1dff5, fade01f`.

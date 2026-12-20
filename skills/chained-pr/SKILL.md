---
name: chained-pr
description: "Trigger: single PR, create/open a PR, chained/stacked PRs, chain of PRs, gh stack, feature-branch chain, rebase a layer, review fix in a layer, armá la cadena, partí la rama en PRs encadenadas, cadena de PRs, rebaseé la cadena, arreglá la capa. Use the codemode tool chained_pr to build, refresh, merge and correct chained PRs."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.1"
---

# Chained PR

## Activation Contract

Load for a single PR, a possible chain, or merge/refresh/fix/rebase.

Call `await tools.chained_pr({...})` in codemode (find via `ALL_TOOLS`/`searchTools`).

## Hard Rules

- One conventional commit = one layer (`type/slug`); single/non-conventional/merge refused.
- Never choose the strategy yourself: ask a candidate among `stacked-to-main`, `feature-branch-chain`, `single-pr` (single-pr always offered).
- Candidate only: **> 2 commits** AND authored changed lines **> 400** (via `git diff --numstat <base>...<branch>`, lockfile excluded). Else direct single PR, no question: 1 commit (any size) or `<= 400` lines.
- Never hand-edit per-layer PR bodies; use `action: "refresh"`.
- `chained_pr` runs `gh stack` (build/refresh, top layer checked out); direct use only for merge/fix/rebase (reference), from a stack member (source exits 2).
- Exit 9 (stacks disabled): report + recommend single PR; never hand-build/auto-resolve/force divergence.
- Never run bare interactive `gh stack` forms (`submit`, `init`, `view`, `switch`, `modify`).

## Decision Gates

| Situation | Action |
| --- | --- |
| Direct single PR: 1 commit (any size) or <= 400 lines | Single-pr; no question, no `chained_pr` |
| Chain candidate: > 2 commits and > 400 lines | Ask: `stacked-to-main`, `feature-branch-chain`, `single-pr` |
| Candidate, chain strategy chosen | `await tools.chained_pr({ branch, strategy, issue?, base?, checks?, body? })` |
| Fix, rebase, conflict or merge | Read [references/merge-and-fix.md](references/merge-and-fix.md) first |
| Bodies need regeneration | `await tools.chained_pr({ action: "refresh" })` |

### Single-pr path

Project PR template (order/fallback: [references/single-pr.md](references/single-pr.md)); use only that template, else `assets/PULL_REQUEST_TEMPLATE.md`. Agent writes a conventional PR title, fills `What and why` / `How it was tested` from the commit description, marks the checklist honestly from what actually ran, follows it for target/issue/label/CI. Then plain `gh pr create --repo <owner/repo> --base <base> --title "<conventional title>" --body-file <body-file>` (no `chained_pr`).

### Chain build

`checks` is mandatory when the repo PR template has checklist sections (extracted; pass only the items that passed, `note` for items ending in `:`, `checks: []` when none passed) and must be omitted otherwise. Checklists appear only on the main PR (last layer for `stacked-to-main`, tracker for `feature-branch-chain`), at the end of the body with `Type` marked. Layer sections come from each commit description. `body?` (build only): fill only when strategy is `feature-branch-chain`, with exactly two non-empty sections `[whatAndWhy, tested]` for the whole chain (recorded in the tracker anchor; refresh keeps them; ignored for `stacked-to-main`). No `body` → one tracker line per layer.

## Execution Steps

1. Single-pr path, or build: `await tools.chained_pr({ branch: "feat/video-fixes", strategy: "stacked-to-main" })` (+`checks`/`body?` per Chain build).
2. Read summary; background CI waits per PR; do not dump bodies.
3. On `code=9` report; on `code=3` stop, follow reference conflict procedure.
4. After fix/rebase: refresh (Decision Gates) + comment on affected PRs.

## Output Contract

Report strategy/order/PRs, main PR, draft fallback, blockers; merge/fix/conflict: command path, target, checks, verified `gh stack view --json`.

## References

- [merge-and-fix.md](references/merge-and-fix.md) — merge/fix/rebase, exit codes.

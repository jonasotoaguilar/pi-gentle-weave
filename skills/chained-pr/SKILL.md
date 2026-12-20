---
name: chained-pr
description: "Trigger: chained/stacked PRs, chain of PRs, gh stack, feature-branch chain, rebase a layer, review fix in a layer, armá la cadena, partí la rama en PRs encadenadas, cadena de PRs, rebaseé la cadena, arreglá la capa. Use the codemode tool chained_pr to build, refresh, merge and correct chained PRs."
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "1.1"
---

# Chained PR

## Activation Contract

Load for a chained/stacked PR, or merge/refresh/fix/rebase of a chain. Do not follow `gentle-ai-chained-pr`; this supersedes it.

`chained_pr` is codemode-exposed: call `await tools.chained_pr({...})` in codemode (find via `ALL_TOOLS`/`searchTools`).

## Hard Rules

- One conventional commit = one layer (`type/slug`); single-commit/non-conventional/merge commits refused.
- Never choose the strategy yourself: ask a candidate among `stacked-to-main`, `feature-branch-chain`, `single-pr` (single-pr always offered).
- Candidate only: **> 2 commits** AND authored changed lines **> 400** (additions+deletions via `git diff --numstat <base>...<branch>`, lockfile files excluded). Else direct single PR, no question: 1 commit (any size) or `<= 400` lines.
- Never hand-edit per-layer PR bodies; call `action: "refresh"`.
- Run `gh stack` from a stack member (tool leaves worktree on top layer); source branch exits 2.
- Exit 9 (stacks disabled): report, recommend single PR; never hand-build, auto-resolve conflicts, or force divergence.
- Never run bare interactive `gh stack` forms (`submit`, `init`, `view`, `switch`, `modify`).

## Decision Gates

| Situation | Action |
| --- | --- |
| Direct single PR: 1 commit (any size) or <= 400 lines | Single-pr path; no question, no `chained_pr` |
| Chain candidate: > 2 commits and > 400 lines | Ask: `stacked-to-main`, `feature-branch-chain`, `single-pr` |
| Candidate, chain strategy chosen | `await tools.chained_pr({ branch, strategy, issue?, base?, checks? })` |
| Fix, rebase, conflict or merge | Read [references/merge-and-fix.md](references/merge-and-fix.md) first |
| Bodies need regeneration | `await tools.chained_pr({ action: "refresh" })` |

### Single-pr path

Read project PR template: `.github/PULL_REQUEST_TEMPLATE.md`, `.github/pull_request_template.md`, `docs/PULL_REQUEST_TEMPLATE.md`, `docs/pull_request_template.md`, `PULL_REQUEST_TEMPLATE.md`, `pull_request_template.md`; use only that template. If project has none, use `assets/PULL_REQUEST_TEMPLATE.md`. The agent fills `What and why` / `How it was tested` from the commit description and marks the checklist honestly from what actually ran. Then plain `gh pr create --base <default>` (no `chained_pr`).

### Chain build

Pass `checks` only when the repo PR template has checklist sections (tool extracts them; pass only the items that passed, `note` for items ending in `:`). Checklist sections appear only on the main PR (last layer for `stacked-to-main`, tracker for `feature-branch-chain`). `What and why` / `How it was tested` come from each commit description. Commits need a conventional subject, both sections and a `Risk:` trailer (`Risk: none`); the always-active bash commit guard blocks otherwise, and `chained_pr` refuses the chain listing the offending commits — amend the commit message.

## Execution Steps

1. Single-pr path, or build: `await tools.chained_pr({ branch: "feat/video-fixes", strategy: "stacked-to-main" })`, adding `checks` per Chain build.
2. Read summary; background CI waits per PR; do not dump bodies.
3. On `code=9` report; on `code=3` stop, follow reference conflict procedure.
4. After layer fix/rebase, `await tools.chained_pr({ action: "refresh" })` and comment on affected PRs.

## Output Contract

Report strategy, order, PR numbers/URLs, main PR, skipped labels, draft fallback, blockers; merge/fix/conflict: command path, target, checks, verified `gh stack view --json`.

## References

- [merge-and-fix.md](references/merge-and-fix.md) — merge/fix/rebase, exit codes.

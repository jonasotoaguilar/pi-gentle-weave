---
name: chained-pr
description: "Trigger: single PR, create/open a PR, chained/stacked PRs, chain of PRs, gh stack, feature-branch chain, rebase a layer, review fix in a layer, armá la cadena, partí la rama en PRs encadenadas, cadena de PRs, rebaseé la cadena, arreglá la capa. Single PRs follow the single-pr path; chains use the codemode tool chained_pr."
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "1.1"
---

# Chained PR

## Activation Contract

Load for creating or opening a single PR, a chained/stacked PR, or merge/refresh/fix/rebase of a chain. Do not follow `gentle-ai-chained-pr`; this supersedes it.

`chained_pr` is codemode-exposed: `await tools.chained_pr({...})`.

## Hard Rules

- One commit = one layer (`type/slug`); the tool refuses single-commit and merge commits.
- Never choose strategy yourself: ask among `stacked-to-main`, `feature-branch-chain`, `single-pr` (always offered).
- Candidate only: **> 2 commits** AND authored changed lines **> 400** (via `git diff --numstat <base>...<branch>`, lockfiles excluded). Else direct single PR, no question: 1 commit (any size) or `<= 400` lines.
- Never hand-edit per-layer PR bodies; call `action: "refresh"`.
- Run `gh stack` from a stack member (tool leaves top layer); source branch exits 2.
- Exit 9 (stacks disabled): report, recommend single PR; never hand-build, auto-resolve conflicts, or force divergence.
- Never run bare interactive `gh stack` forms (`submit`, `init`, `view`, `switch`, `modify`).

## Decision Gates

| Situation | Action |
| --- | --- |
| Direct single PR: 1 commit (any size) or <= 400 lines | Single-pr path; no question, no `chained_pr` |
| Chain candidate: > 2 commits and > 400 lines | Ask: `stacked-to-main`, `feature-branch-chain`, `single-pr` |
| Candidate, chain strategy chosen | `await tools.chained_pr({ branch, strategy, issue?, base?, checks })` |
| Fix, rebase, conflict or merge | Read [references/merge-and-fix.md](references/merge-and-fix.md) first |
| Bodies need regeneration | `await tools.chained_pr({ action: "refresh" })` |

### Single-pr path

Single PR title must be conventional: `type(scope): description` or `type: description` (type build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test, optional lowercase scope `a-z0-9._-`, optional `!`, description after `: `; bash-guarded). PR template, in order: `.github/PULL_REQUEST_TEMPLATE.md`, `.github/pull_request_template.md`, `docs/PULL_REQUEST_TEMPLATE.md`, `docs/pull_request_template.md`, `PULL_REQUEST_TEMPLATE.md`, `pull_request_template.md` — use only that template, else `assets/PULL_REQUEST_TEMPLATE.md`. Fill `What and why` / `How it was tested` from the commit description, mark only checklist items that actually passed, then plain `gh pr create --base <default> --title "<conventional title>"` (no `chained_pr`).

### Chain build

`checks` is mandatory when the repo PR template has checklist sections (tool extracts them; pass only items that passed, `note` for items ending in `:`, `checks: []` when none passed) and must be omitted otherwise; preflight fails either way. Checklist sections render at the very end of the main PR body only (last layer / tracker), `Type` auto-marked from the commit type. `What and why` / `How it was tested` come from each commit description.

## Execution Steps

1. Single-pr path, or build: `await tools.chained_pr({ branch: "feat/video-fixes", strategy: "stacked-to-main" })`, `checks` per Chain build.
2. Read summary; background CI waits per PR; do not dump bodies.
3. On `code=9` report; on `code=3` stop, follow reference conflict procedure.
4. After layer fix/rebase, `await tools.chained_pr({ action: "refresh" })` and comment on affected PRs.

## Output Contract

Report strategy, order, PRs, main PR, draft fallback, blockers; merge/fix/conflict: command path, target, checks, verified `gh stack view --json`.

## References

- [merge-and-fix.md](references/merge-and-fix.md) — merge/fix/rebase, exit codes.

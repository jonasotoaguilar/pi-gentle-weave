---
name: chained-pr
description: "Trigger: single PR, create/open a PR, chained/stacked PRs, gh stack, feature-branch chain, rebase a layer, review fix, armá la cadena, PRs encadenadas, rebaseé la cadena, arreglá la capa. Single PR: repo template + conventional title; chains: codemode `chained_pr`."
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "1.1"
---

# Chained PR

## Activation Contract

Load for creating or opening a single PR, a chained/stacked PR, or chain merge/refresh/fix/rebase.

`chained_pr` (codemode): `await tools.chained_pr({...})`.

## Hard Rules

- One commit = one layer (`type/slug`); single-commit/merge commits refused.
- Never choose strategy yourself: ask among `stacked-to-main`, `feature-branch-chain`, `single-pr` (always offered).
- Candidate: **> 2 commits** AND **> 400** lines (`git diff --numstat <base>...<branch>`, lockfiles excluded); else single PR, no question: 1 commit (any size) or `<= 400` lines.
- Never hand-edit per-layer PR bodies; call `action: "refresh"`.
- `chained_pr` runs `gh stack` for build/refresh (leaves the top layer checked out); run `gh stack` only for merge/fix/rebase in references/merge-and-fix.md, from a stack member (the source branch exits 2).
- Exit 9 (stacks disabled): report, recommend a single PR; never hand-build/auto-resolve/force divergence.

## Decision Gates

| Situation | Action |
| --- | --- |
| Below threshold | Single-pr path |
| Chain candidate, strategy chosen | Chain build |
| Fix, rebase, conflict or merge | Read [references/merge-and-fix.md](references/merge-and-fix.md) |

### Single-pr path

- resolve the repository from `origin`, never assume `main`, pass `--repo` and `--base` explicitly (resolved target), open/merge only within the user's authorization.
- Single PR title must be conventional: `type(scope): description` or `type: description` (type build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test, optional lowercase scope `a-z0-9._-`, optional `!`, description after `: `).
- Template: `.github/PULL_REQUEST_TEMPLATE.md`, `.github/pull_request_template.md`, `docs/PULL_REQUEST_TEMPLATE.md`, `docs/pull_request_template.md`, `PULL_REQUEST_TEMPLATE.md`, `pull_request_template.md`; use only that template; fallback `assets/PULL_REQUEST_TEMPLATE.md`.
- Fill `What and why` / `How it was tested` from the commit description; record only commands actually run; link supplied issue with `Closes`/`Fixes`/`Resolves #N` (`Refs #N` when not closing); mark only checklist items that actually passed; never attest an unverified check.
- Apply matching type label when present (`feat`/`perf` → `enhancement`, `fix` → `bug`, `docs` → `documentation`), never create labels, follow its policy, merge only once required CI passes.
- Write body to file, then `gh pr create --repo <owner/repo> --base <base> --title "<conventional title>" --body-file <file>` (no `chained_pr`).

### Chain build

- `checks` is mandatory when the repo PR template has checklist sections, must be omitted otherwise; pass only items that passed (`note` for items ending in `:`), `checks: []` when none passed.
- Checklist: at the very end of the main PR body only (last layer / tracker), `Type` auto-marked.
- `What and why` / `How it was tested` from each commit description.

## Execution Steps

1. Build: `await tools.chained_pr({ branch: "feat/x", strategy: "stacked-to-main", checks })`; `issue` and `base` are optional, and `checks` follows the Chain build rule (bad checks fail preflight).
2. Read summary; wait CI per PR in background; no body dumps.
3. On `code=3` stop and follow the reference conflict procedure.
4. After fixing/rebasing a layer, `chained_pr({ action: "refresh" })` and comment on affected PRs.

## Output Contract

Report strategy, order, PRs, main PR, draft fallback, blockers; merge/fix/conflict: command path, target, checks, verified `gh stack view --json`.

## References

- [merge-and-fix.md](references/merge-and-fix.md) — merge/fix/rebase.

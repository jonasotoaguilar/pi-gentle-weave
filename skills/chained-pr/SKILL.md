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

Load when a branch with 2+ conventional commits becomes a chained/stacked PR, or when merging, refreshing, fixing or rebasing an existing chain. Do not follow `gentle-ai-chained-pr`; this skill supersedes it.

`chained_pr` is **codemode-exposed**: call `await tools.chained_pr({...})` from a codemode script (find it with `ALL_TOOLS` or `searchTools("chained_pr")`). It is not a top-level tool.

## Hard Rules

- One conventional commit = one layer branch (`type/slug`); single-commit branches and non-conventional or merge commits are refused. A single PR uses plain `gh pr create --base <default>`.
- Never choose the strategy yourself: ask the user for `stacked-to-main` or `feature-branch-chain`.
- Never hand-edit per-layer PR bodies; call `action: "refresh"`.
- Run `gh stack` commands from a stack member branch (the tool leaves the worktree on the top layer); the original source branch exits 2.
- Exit 9 (stacks disabled): report and recommend a single PR; never hand-build the chain. Never auto-resolve rebase conflicts or force divergence.
- Never run bare interactive `gh stack` forms (`submit`, `init`, `view`, `switch`, `modify`).

## Decision Gates

| Situation | Action |
| --- | --- |
| 1 commit or single PR | `gh pr create --base <default>`; no tool |
| 2+ conventional commits, chain wanted | `await tools.chained_pr({ branch, strategy, issue?, base? })` |
| Strategy not chosen | Ask: `stacked-to-main` or `feature-branch-chain` |
| Repo refuses stacks (exit 9) | Report; recommend a single PR |
| Fix, rebase, conflict or merge | Read [references/merge-and-fix.md](references/merge-and-fix.md) first |
| Bodies need regeneration | `await tools.chained_pr({ action: "refresh" })` |

## Execution Steps

1. Build: `await tools.chained_pr({ branch: "feat/video-fixes", strategy: "stacked-to-main", issue: 42 })`.
2. Read the compact summary; launch CI waits in the background per PR number; do not dump full bodies.
3. On `code=9` report the block; on `code=3` stop and follow the conflict procedure in the reference.
4. After any layer fix or rebase, call `await tools.chained_pr({ action: "refresh" })` and comment on affected PRs.

## Output Contract

Report strategy, chain order, PR numbers/URLs, main PR, skipped labels, draft fallback and blockers. For merge, correction or conflict outcomes, include the command path, target, checks and verified `gh stack view --json` state.

## References

- [references/merge-and-fix.md](references/merge-and-fix.md) — merge commands per strategy, corrections, rebase conflicts, divergence and exit codes.

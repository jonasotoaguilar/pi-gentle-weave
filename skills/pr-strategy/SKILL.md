---
name: pr-strategy
description: "Trigger: single PR, create/open a PR, chained/stacked PRs, chain of PRs, gh stack, feature-branch chain, rebase a layer, review fix in a layer, armá la cadena, partí la rama en PRs encadenadas. Use pr_publish to publish single PRs and chained PRs."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.3"
---

# PR Strategy

## Activation Contract

Load for a single PR, a chain, or merge/fix/rebase. Call `await tools.pr_publish({...})` in codemode; reading this file appends `mode active: <mode>`, the only source of the mode, and the repo's `pr_publish \`checks\`` line listing the exact checklist items.

## Hard Rules

- The mode decides the strategy: omit `strategy` and `pr_publish` resolves it from the active mode (in `ask` mode, a candidate asks the user and passes the chosen strategy; a non-candidate uses `single-pr`); unknown candidacy fails closed. An explicit contradictory strategy is refused with the allowed one.
- `pr_publish` only publishes; after a PR exists it is plain `git`/`gh` work ([merge.md](references/merge.md), [rebase-fix.md](references/rebase-fix.md)).
- Chains publish with `gh stack` when installed, otherwise plain `gh`; `pr_publish` chooses automatically and its output names the backend (`backend: gh stack` or `backend: gh`) — record it for merge. Exit 9: falls back to plain `gh`.
- Pass `workspace` with the worktree path when the branch lives in a worktree; omit it only when the work is in the primary checkout.

## Decision Gates

| mode active | strategy |
| --- | --- |
| `ask` | candidate → ask the user, then pass the chosen strategy (`stacked-to-main`, `feature-branch-chain`, `single-pr`; single-pr always offered); not a candidate → omit for `single-pr` |
| `single-pr` | always `single-pr`, even for a candidate |
| `stacked-main` | candidate → `stacked-to-main`; else `single-pr` |
| `feature-main` | candidate → `feature-branch-chain`; else `single-pr` |

Candidate: **> 2 commits** AND authored changed lines **> 400** (`git diff --numstat <base>...<branch>`, lockfile excluded).

| Situation | Action |
| --- | --- |
| Merge a PR or chain | Read [merge.md](references/merge.md) first |
| Fix, rebase or conflict | Read [rebase-fix.md](references/rebase-fix.md) first |

### Fields

| Field | Fill |
| --- | --- |
| `branch` | branch to publish |
| `strategy` | optional: omit it and the active mode applies (in `ask` mode, omit for a non-candidate; for a candidate choose with the user and pass the chosen one) |
| `body` | `[whatAndWhy, tested]`: what changed and why, then how it was tested; mandatory for `feature-branch-chain` and `single-pr`, ignored by `stacked-to-main` |
| `checks` | mandatory on every call: passed items as `[{ item, note? }]`; pass only those that passed (`[]` if none passed); the `pr_publish \`checks\`` line at the end of this read lists the exact items, or says the repo has no checklist sections and then pass `[]` |
| `issue` | issue number linked as `Closes #N` on the main PR |
| `base` | override the default base only when needed |
| `workspace` | worktree path when the branch lives there |

## Execution Steps

1. Publish: omit `strategy` and the active mode applies (in `ask` mode only a candidate requires adding the strategy chosen with the user): `await tools.pr_publish({ branch: "feat/video-fixes", body: ["Why it changed", "Tests run"] })`; add `checks`, `issue`, `workspace` when they apply.
2. On a checklist refusal, retry with the passed items it lists.
3. Read the summary; do not dump bodies.
4. Merge with [merge.md](references/merge.md); after a fix on a published PR, follow [rebase-fix.md](references/rebase-fix.md).

## Output Contract

Report strategy, backend (`gh stack` or `gh`), PR numbers and order, drafts, and blockers.

## References

- [merge.md](references/merge.md) — merge a PR or chain.
- [rebase-fix.md](references/rebase-fix.md) — fix, rebase, conflicts.

# Merge a PR or a chain

## Current branch

- Run `gh stack` operations from a stack member (a layer branch, or the tracker); the original source branch is not a member and `gh stack view` from it exits 2.
- Never run bare interactive forms (`gh stack submit`, `init`, `view`, `switch`, `modify`): pass `--auto`/`--json`/`--yes`.
- Pick the chain flow by the backend recorded at publish time (`backend: gh stack` or `backend: gh`); detect it when unknown (tracked stack vs plain-`gh` chain).

## Single PR

Merge with plain `gh pr merge <pr-number>` once required checks are green (explicit user authorization required), following the repository's merge policy.

## Chain (explicit user authorization, required checks green)

### `backend: gh stack`

- `stacked-to-main`: verify with `gh stack view --json`, then `gh stack merge <top-pr-number> --yes --merge` (omit `--merge` when the repository uses a merge queue). Never merge members individually: `gh pr merge` is rejected for PRs in a server-side gh stack.
- `feature-branch-chain`: `gh stack merge <top-layer-pr-number> --yes --merge` lands the layers into the tracker; then `gh pr ready <tracker-pr-number>`, wait for required checks, and `gh pr merge <tracker-pr-number> --merge`.
- Members must be open (non-draft); branch protection and merge queue are evaluated by GitHub. Confirm with `gh stack view --json`; a queued merge is not merged. Stop and re-read state on rejection.

### `backend: gh` (plain `gh`)

Merge bottom-up, one PR at a time; explicitly retarget the next PR — never assume a branch was retargeted (auto-retarget only happens when the head branch is deleted).

- `stacked-to-main`: for each layer PR from the bottom: confirm `gh pr view <pr-number> --json baseRefName,headRefName,state` shows the expected base; `gh pr merge <pr-number>` (add `--merge` unless the repository uses a merge queue); then `gh pr edit <next-pr-number> --base <base the merged PR had>` before merging the next one; the top PR targets the default branch. With squash/rebase merges, rebase the next layer onto the new base (`git rebase --onto <new-base> <old-base> <layer-branch>`, `git push --force-with-lease`) before merging it; merge commits keep ancestry clean.
- `feature-branch-chain`: merge each layer PR into the tracker bottom-up the same way (the bottom layer's base is the tracker branch; after merging layer N into the tracker, `gh pr edit <next-pr-number> --base <tracker-branch>`); then `gh pr ready <tracker-pr-number>`, wait for required checks, and `gh pr merge <tracker-pr-number> --merge`.

## Exit codes

- `2`: not part of a stack — "is not part of a stack" is a confirmed non-member (single PR merges with ordinary `gh pr merge`); any other exit-2 message is a lookup error and stops the flow.

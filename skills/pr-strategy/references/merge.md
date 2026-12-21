# Merge a PR or a chain

Read this when merging a single PR or a chain; the tool schema covers the build arguments. `pr_publish` only publishes: everything after a PR exists is plain `git`/`gh` work. Fixes and rebases live in [rebase-fix.md](rebase-fix.md).

## Current branch

- `gh stack init` leaves the worktree on the top layer branch. `view`, `submit` and `merge` resolve the stack from the current branch: run them from a stack member (any layer, or the feature tracker when it is the stack trunk). The original source branch is not a member; `gh stack view` from it exits 2.
- Never run bare interactive forms (`gh stack submit`, `init`, `view`, `switch`, `modify`): pass `--auto`/`--json`/`--yes` as shown.
- A `pr_publish` build runs from the session cwd unless `workspace` names the worktree holding the branch; then every git/gh operation of the build runs from that path.

## Merge a single PR

A `single-pr` PR is not a stack: merge it with plain `gh pr merge <pr-number>` once required checks are green (explicit user authorization required), following the repository's merge policy (merge commit, squash or rebase as the repo uses).

## Merge the whole chain (explicit user authorization, required checks green)

- **stacked-to-main**: verify target and included PRs with `gh stack view --json`, then `gh stack merge <top-pr-number> --yes --merge` (omit `--merge` when the repository uses a merge queue). This atomically lands the stack on the default branch. Never merge members individually.
- **feature-branch-chain**: `gh stack merge <top-layer-pr-number> --yes --merge` lands the layers into the tracker; then `gh pr ready <tracker-pr-number>`, wait for required checks, and `gh pr merge <tracker-pr-number> --merge`.
- Members must be open (non-draft); branch protection and merge queue are evaluated by GitHub and cannot be bypassed. Confirm with `gh stack view --json`; a queued merge is not merged. Stop and re-read state on rejection.

## Exit codes

- `9`: stacked PRs disabled/unavailable in the repository — stop, report, recommend a single PR; never build a chain by hand.
- `2`: not part of a stack — read the message: "is not part of a stack" is a confirmed non-member (single PR merges with ordinary `gh pr merge`), any other exit-2 message is a lookup error and stops the flow.

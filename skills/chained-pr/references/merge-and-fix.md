# Merge, fix and rebase a chain

Read this when merging, correcting, rebasing or unblocking a chain; the tool schema covers build and refresh arguments.

## Current branch

- `gh stack init` leaves the worktree on the top layer branch. `view`, `submit`, `merge` and `refresh` resolve the stack from the current branch: run them from a stack member (any layer, or the feature tracker when it is the stack trunk). The original source branch is not a member; `gh stack view` from it exits 2.
- Never run bare interactive forms (`gh stack submit`, `init`, `view`, `switch`, `modify`): pass `--auto`/`--json`/`--yes` as shown.

## Merge the whole chain (explicit user authorization, required checks green)

- **stacked-to-main**: verify target and included PRs with `gh stack view --json`, then `gh stack merge <top-pr-number> --yes --merge` (omit `--merge` when the repository uses a merge queue). This atomically lands the stack on the default branch. Never merge members individually.
- **feature-branch-chain**: `gh stack merge <top-layer-pr-number> --yes --merge` lands the layers into the tracker; then `gh pr ready <tracker-pr-number>`, wait for required checks, and `gh pr merge <tracker-pr-number> --merge`.
- Members must be open (non-draft); branch protection and merge queue are evaluated by GitHub and cannot be bypassed. Confirm with `gh stack view --json`; a queued merge is not merged. Stop and re-read state on rejection.

## Correct or implement review feedback in the owning layer

1. Locate the owner: `gh stack view --json`, `git log`, `git diff <base>..<layer> --stat`. If the chain is not tracked locally, `gh stack checkout <pr-number>` adopts it.
2. `gh stack checkout <layer-branch>` and work in the worktree path it reports (with managed worktrees the branch may live elsewhere).
3. Commit conventionally there: `git commit --amend` for review feedback (keeps the layer one unit), or a new commit for a later bug fix.
4. Propagate upward: `gh stack rebase --upstack`, then `gh stack sync` (or `gh stack push`).
5. Refresh bodies with `await tools.chained_pr({ "action": "refresh" })` (add `"branch"` when the chain is not the current branch) and comment what changed with `gh pr comment <n> --body "..."`. Refresh re-renders the tracker from the chain `body` recorded in its anchor commit (or the compact one-line-per-layer fallback when none was recorded); never pass `body` to refresh — it is build-only.

## Conflicts (exit 3)

Never auto-resolve. `gh stack rebase --upstack` exits 3 and stops mid-flight; `gh stack sync` restores every branch before exiting 3. Either run `gh stack rebase --abort` (restores every branch) or resolve paths, `git add` them, and repeat `gh stack rebase --continue` per layer. Do not loop on the same conflict.

## Divergence (`Sync aborted`, exit 0)

`sync` prints both chains and changes nothing. Report both and stop; never force. Keep remote: `gh stack unstack --local`, then `gh stack checkout <stack-number>`. Keep local: `gh stack unstack`, then `gh stack submit --auto --open`.

## Exit codes

- `9`: stacked PRs disabled/unavailable in the repository — stop, report, recommend a single PR; never build a chain by hand.
- `3`: rebase conflict (above).
- `Sync aborted` (exit 0): divergence; report.
- `2`: not part of a stack — a single PR is merged with ordinary `gh pr merge`.

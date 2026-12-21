# Fix, rebase and unblock a PR or chain

Read this when correcting, rebasing or unblocking work on an existing PR or chain; the tool schema covers the build arguments. `pr_publish` only publishes: everything after a PR exists is plain `git`/`gh` work. Merging lives in [merge.md](merge.md).

## Current branch

- Run stack operations from a stack member: `gh stack init` leaves the worktree on the top layer branch, and the original source branch is not a member (`gh stack view` from it exits 2).
- Never run bare interactive forms (`gh stack submit`, `init`, `view`, `switch`, `modify`): pass `--auto`/`--json`/`--yes` as shown.
- A `pr_publish` build runs from the session cwd unless `workspace` names the worktree holding the branch; then every git/gh operation of the build runs from that path.

## After a commit on an existing PR (fix or new work)

Commit and push first: the commit is what updates the PR. Then decide comment or body edit:

- The PR body still represents the change (a fix or new work within the described scope): leave the body untouched and say what changed with `gh pr comment <n> --body "..."`.
- The body no longer matches (scope, title, tested items or checklist changed): update the description with `gh pr edit <n>` (`--body`/`--body-file`).

### Single PR

A plain commit and push on its branch updates the PR: no stack, no rebase machinery. Then apply the comment-or-edit rule above.

### Chain: first detect how it was created

Run `gh stack view --json` from a layer branch before touching anything:

- **Entry exists → tracked `gh stack` chain.** Locate the owning layer (`gh stack view --json`, `git log`, `git diff <base>..<layer> --stat`). `gh stack checkout <layer-branch>` and work in the worktree path it reports (with managed worktrees the branch may live elsewhere). Commit conventionally there (`git commit --amend` for review feedback, keeping the layer one unit, or a new commit for a later bug fix), then propagate upward with `gh stack rebase --upstack` and `gh stack sync`. Then apply the comment-or-edit rule to each affected PR.
- **Confirmed non-member (`gh stack view --json` exits 2 saying the current branch is not part of a stack) and the layer PR bases chain to another layer branch → plain-`gh` chain**: rebase manually, layer by layer from the bottom up: `git rebase --onto <new-base> <old-base> <layer-branch>`, then push that layer with `git push --force-with-lease <remote> <layer-branch>` before moving to the next layer (its base is the layer just pushed). Then apply the comment-or-edit rule to each affected PR.
- **Any other lookup outcome** (detached HEAD or not on a branch, a failing `gh stack view --json`, no entry whose PR bases are not chained): other lookup errors stop and report; never assume a plain-`gh` chain and never rebase from an unproven detection.

## Conflicts (exit 3)

Never auto-resolve. `gh stack rebase --upstack` exits 3 and stops mid-flight; `gh stack sync` restores every branch before exiting 3. Either run `gh stack rebase --abort` (restores every branch) or resolve paths, `git add` them, and repeat `gh stack rebase --continue` per layer. Do not loop on the same conflict. On a plain-`gh` chain, stop the manual rebase, resolve, and continue with `git rebase --continue` the same way.

## Divergence (`Sync aborted`, exit 0)

`sync` prints both chains and changes nothing. Report both and stop; never force. Keep remote: `gh stack unstack --local`, then `gh stack checkout <stack-number>`. Keep local: `gh stack unstack`, then `gh stack submit --auto --open`.

## Exit codes

- `3`: rebase conflict (above).
- `Sync aborted` (exit 0): divergence; report.
- `2`: not part of a stack — read the message: "is not part of a stack" is a confirmed non-member (a plain-`gh` chain follows the manual rebase above), any other exit-2 message is a lookup error and stops the flow.

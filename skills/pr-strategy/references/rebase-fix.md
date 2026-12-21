# Fix, rebase and unblock a PR or chain

Fixes and new work on a published PR are plain `git`/`gh` work.

## After a change on an existing PR

Commit and push first; the commit is what updates the PR. Then:

- The PR body still matches the change: leave it untouched and say what changed with `gh pr comment <n> --body "..."`.
- The body no longer matches (scope, title, tested items or checklist changed): update it with `gh pr edit <n>` (`--body`/`--body-file`).

### Single PR

A plain commit and push on its branch updates the PR: no stack, no rebase machinery.

### Chain: detect how it was created

Run `gh stack view --json` from a layer branch before touching anything (or use the `backend: gh` recorded at publish time):

- **Entry exists → tracked chain.** Locate the owning layer (`gh stack view --json`, `git log`, `git diff <base>..<layer> --stat`). `gh stack checkout <layer-branch>` and work in the worktree path it reports (with managed worktrees the branch may live elsewhere). Amend or add commits there, then `gh stack rebase --upstack` and `gh stack sync`; apply the comment-or-edit rule to each affected PR.
- **Plain-`gh` chain (`backend: gh`): confirmed non-member (`gh stack view --json` exits 2 saying the current branch is not part of a stack) and the layer PR bases chain to another layer branch**: rebase manually, layer by layer from the bottom: `git rebase --onto <new-base> <old-base> <layer-branch>`, then push that layer with `git push --force-with-lease <remote> <layer-branch>` before the next layer (its base is the layer just pushed); then apply the comment-or-edit rule to each affected PR.
- **Any other lookup outcome** (detached HEAD, a failing `gh stack view --json`, no entry whose PR bases are chained): other lookup errors stop and report; never assume a plain-`gh` chain and never rebase from an unproven detection.

## Conflicts (exit 3)

Never auto-resolve. `gh stack rebase --upstack` exits 3 mid-flight and `gh stack sync` restores every branch; run `gh stack rebase --abort` (restores every branch) or resolve paths, `git add` them, and repeat `gh stack rebase --continue` per layer. Do not loop on the same conflict. On a plain-`gh` chain, stop the manual rebase, resolve, and continue with `git rebase --continue` the same way.

## Divergence (`Sync aborted`, exit 0)

`sync` prints both chains and changes nothing. Report both and stop; never force. Keep remote: `gh stack unstack --local`, then `gh stack checkout <stack-number>`. Keep local: `gh stack unstack`, then `gh stack submit --auto --open`.

## Exit codes

- `3`: rebase conflict (above).
- `Sync aborted` (exit 0): divergence; report.
- `2`: not part of a stack — "is not part of a stack" is a confirmed non-member (a plain-`gh` chain follows the manual rebase above); any other exit-2 message is a lookup error and stops the flow.

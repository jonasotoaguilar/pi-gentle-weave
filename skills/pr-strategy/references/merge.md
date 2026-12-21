# Merge a PR or a chain

## Current branch

- Run `gh stack` operations from a stack member (a layer branch, or the tracker); the original source branch is not a member and `gh stack view` from it exits 2.
- Never run bare interactive forms (`gh stack submit`, `init`, `view`, `switch`, `modify`): pass `--auto`/`--json`/`--yes`.

## Single PR

Merge with plain `gh pr merge <pr-number>` once required checks are green (explicit user authorization required), following the repository's merge policy.

## Chain (explicit user authorization, required checks green)

- `stacked-to-main`: verify with `gh stack view --json`, then `gh stack merge <top-pr-number> --yes --merge` (omit `--merge` when the repository uses a merge queue). Never merge members individually.
- `feature-branch-chain`: `gh stack merge <top-layer-pr-number> --yes --merge` lands the layers into the tracker; then `gh pr ready <tracker-pr-number>`, wait for required checks, and `gh pr merge <tracker-pr-number> --merge`.
- Members must be open (non-draft); branch protection and merge queue are evaluated by GitHub. Confirm with `gh stack view --json`; a queued merge is not merged. Stop and re-read state on rejection.

## Exit codes

- `9`: stacked PRs disabled/unavailable — stop, report, recommend single PR; never build a chain by hand.
- `2`: not part of a stack — "is not part of a stack" is a confirmed non-member (single PR merges with ordinary `gh pr merge`); any other exit-2 message is a lookup error and stops the flow.

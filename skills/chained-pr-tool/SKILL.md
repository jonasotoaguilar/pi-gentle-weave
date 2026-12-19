---
name: chained-pr-tool
description: "Trigger: build, publish, merge or fix a chained/stacked PR chain from an existing branch of conventional commits in this plugin; gh-stack chain, stacked PRs, feature-branch chain, rebase a layer, review fix in a layer. Also load on natural paraphrases, EN or ES: \"armá la cadena\", \"partí la rama en PRs encadenadas\", \"stacked PRs\", \"cadena de PRs\", \"rebaseé la cadena\", \"arreglá la capa\"."
---

# Chained PR tool

Owns the chained/stacked PR workflow of this plugin. The tool does the mechanical work in one call; this skill decides when to call it, how to merge a chain and how to correct or rebase a layer. Do not load or follow `gentle-ai-chained-pr` for this workflow; this skill supersedes it.

## Build and publish a chain (one tool call)

Use `chained_pr` when a branch already holds **2 or more conventional commits** and the user wants a chain of PRs:

```json
{ "branch": "feat/video-fixes", "strategy": "stacked-to-main", "issue": 42 }
```

Fields:
- `branch` (required): source branch whose commits become layers, one conventional commit per layer (its `type/slug` branch name comes from the commit).
- `strategy` (required): `stacked-to-main` (every layer lands on the default branch in order; the last PR carries the issue) or `feature-branch-chain` (an empty tracker branch `<branch>-tracker` with a draft tracker PR carrying the issue; layer PRs open on top of it).
- `issue` (optional): GitHub issue number; linked with `Closes #N` on the main PR only.
- `base` (optional): override the verified default branch (gitflow-style repositories).
- `action`: defaults to `build`; `refresh` regenerates PR bodies of an existing chain.

Do not use the tool for a single commit or single PR: use ordinary `gh pr create --base <default>`. The tool refuses single-commit branches and non-conventional or merge commits; fix the commits and retry.

The tool returns a compact summary (order, branches, PR numbers, main PR, labels applied/skipped, status). Read it and launch CI waits in the background per returned PR number; do not dump full PR bodies.

`gh stack init` leaves the worktree checked out on the top layer branch (which is also the branch for `view`, `submit`, `merge` and `refresh`). `gh stack view`/`submit`/`merge` resolve the stack from the current branch: run them from a stack member branch (any layer, or the feature tracker when it is the stack trunk). The original source branch is not a stack member — running `gh stack view` from it exits 2 — so stay on a layer branch or `gh stack checkout` back into the stack.

If the tool reports exit `9` (the repository does not allow stacked PRs), report it and recommend the single-PR path; never rebuild the chain by hand with `gh pr create --base`.

## Merge the whole chain (one command)

Only with explicit user authorization and after required checks are green.

- **stacked-to-main**: verify target and included PRs with `gh stack view --json`, then
  `gh stack merge <top-pr-number> --yes --merge`
  (omit `--merge` when the repository uses a merge queue). This atomically lands the stack down to the default branch. Never merge members individually.
- **feature-branch-chain**: merge the layers into the tracker with
  `gh stack merge <top-layer-pr-number> --yes --merge`,
  then `gh pr ready <tracker-pr-number>`, wait for the tracker's required checks, and `gh pr merge <tracker-pr-number> --merge`.
- Stack members must be open (non-draft) for the stack merge; branch protection and merge queue are evaluated by GitHub and cannot be bypassed. Confirm merged state with `gh stack view --json`; a queued merge is not a merged one. Stop and re-read state on rejection.

## Fix or implement review feedback in the right layer

A change always goes in the layer that owns it, never as a new top layer:

1. Identify the owning layer: `gh stack view --json` for branch/PR order, plus `git log` and `git diff <base>..<layer> --stat` for the code. If an existing open PR chain is not tracked locally, `gh stack checkout <pr-number>` adopts it.
2. `gh stack checkout <layer-branch>` and work in the worktree path that command reports (with managed worktrees the branch may live in another worktree; never assume the current directory).
3. Edit and commit conventionally on that layer. Use `git commit --amend` for review feedback so the layer stays one coherent unit; a later bug fix may be a new commit on the owning layer.
4. Propagate upward: `gh stack rebase --upstack`, then `gh stack sync` (or `gh stack push`).
5. Refresh PR descriptions with `chained_pr({ "action": "refresh" })` (add `"branch"` when the chain is not the current branch) and comment what changed and why on affected PRs (`gh pr comment <n> --body "..."`).

### Rebase conflicts (exit 3)

Never auto-resolve. `gh stack rebase --upstack` exits 3 and stops mid-flight; `gh stack sync` restores every branch before exiting 3. Either run `gh stack rebase --abort` to restore every branch, or resolve the paths, `git add` them, and repeat `gh stack rebase --continue` per layer. Do not let the agent loop on the same conflict.

### Divergence (`Sync aborted`, exit 0)

`sync` prints both chains and changes nothing. Report both and stop; never force. Two explicit paths: keep remote (`gh stack unstack --local`, then `gh stack checkout <stack-number>`) or keep local (`gh stack unstack`, then `gh stack submit --auto --open`).

### Exit codes

- `9` stacked PRs disabled/unavailable in the repository: stop, report, recommend a single PR.
- `3` rebase conflict (see above).
- `Sync aborted` (exit 0): divergence; report.
- `2` not part of a stack: a single PR is merged with ordinary `gh pr merge`, not the stack command.

Never run bare interactive forms (`gh stack submit`, `gh stack init`, `gh stack view`, `gh stack switch`, `gh stack modify`) from this workflow: they open prompts or TUIs and block. Always pass explicit arguments and `--auto`/`--json`/`--yes`.

## Reviewability

Each PR body is generated after publication from real PR numbers and states: the repository PR template is preserved (fallback: plugin template), and a generated block per layer carries Chain Context (position N of M, main PR, base, depends on, follow-up, review budget, starts at/ends with), the chain diagram with 📍, this layer's commits, a files table with diff stats, scope includes/excludes and review notes. Do not hand-edit PR bodies per layer; call `refresh` instead.

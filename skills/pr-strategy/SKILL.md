---
name: pr-strategy
description: "Trigger: single PR, create/open a PR, chained/stacked PRs, chain of PRs, gh stack, feature-branch chain, rebase a layer, review fix in a layer, armá la cadena, partí la rama en PRs encadenadas. Use pr_publish to publish single PRs and chained PRs."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.2"
---

# PR Strategy

## Activation Contract

Load for a single PR, a possible chain, or merge/fix/rebase.

Call `await tools.pr_publish({...})` in codemode. Reading this file appends the active mode as a `mode active: <mode>` line at the end of the read result; that line is the only source of the mode. The Decision Gates table is the only place the mode rule is stated.

## Hard Rules

- `single-pr`: exactly one conventional commit (title = its subject). Chains: one commit = one layer (`type/slug`); non-conventional/merge refused.
- Candidate: **> 2 commits** AND authored changed lines **> 400** (`git diff --numstat <base>...<branch>`, lockfile excluded); more than one commit below it: squash to one commit for single-pr.
- `pr_publish` only publishes; anything after a PR exists is plain `git`/`gh` work ([merge-and-fix.md](references/merge-and-fix.md)).
- `pr_publish` runs `gh stack` for chains; without it, `single-pr` still works and chains refuse. Direct `gh stack` only for merge/fix/rebase, from a stack member (source exits 2).
- Exit 9 (stacks disabled): report + recommend single PR; never hand-build/force it.
- If the work or branch lives in a worktree, pass `workspace` with that path; leave it empty only when the work is in the primary checkout.

## Decision Gates

The active mode decides the strategy; the tool refuses one the mode forbids:

| mode active | strategy |
| --- | --- |
| `ask` | candidate → ask the user (`stacked-to-main`, `feature-branch-chain`, `single-pr`; single-pr always offered); not a candidate → `single-pr` direct |
| `single-pr` | always `single-pr`, even for a candidate |
| `stacked-main` | candidate → `stacked-to-main`; not a candidate → `single-pr` |
| `feature-main` | candidate → `feature-branch-chain`; not a candidate → `single-pr` |

| Situation | Action |
| --- | --- |
| Fix, rebase, conflict or merge | Read [references/merge-and-fix.md](references/merge-and-fix.md) first |

### Single-pr path

`body` is mandatory for `single-pr`: exactly `[whatAndWhy, tested]` — what changed for the user and why, then how it was tested (commands/systems actually run, with evidence). Fill both from the work itself; no template reading needed. The tool assembles the body from the repo checklist sections, `checks`, `Type` marking and `Closes #N`, and labels it.

### Chain build

`checks` is mandatory when the repo PR template has checklist sections (pass only the items that passed, `note` for items ending in `:`, `checks: []` when none passed) and must be omitted otherwise. Checklists appear only on the main PR (last layer for `stacked-to-main`, tracker for `feature-branch-chain`), at the end of the body with `Type` marked. `body?`: fill only for `feature-branch-chain`, exactly `[whatAndWhy, tested]` for the whole chain (ignored for `stacked-to-main`). No `body` → one tracker line per layer.

## Execution Steps

1. Build with the strategy the mode table selects: `await tools.pr_publish({ branch: "feat/video-fixes", strategy: "single-pr", body: ["Why it changed", "Tests run"], workspace: "<worktree path>" })` (+`checks`/`body?` per path above).
2. Read summary; CI waits per PR; do not dump bodies.
3. On `code=3` follow reference conflicts.
4. After a fix or new work on an existing PR: follow [merge-and-fix.md](references/merge-and-fix.md) (post-commit comment-vs-edit rule, single PR vs chain, tracked `gh stack` vs plain-`gh` chain).

## Output Contract

Report strategy/order/PRs, main PR, drafts, blockers; merge/fix: path, target, checks.

## References

- [merge-and-fix.md](references/merge-and-fix.md) — merge/fix/rebase, exit codes.

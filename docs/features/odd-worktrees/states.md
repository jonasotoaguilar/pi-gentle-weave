---
title: ODD worktrees — states
owner: TBD
sources:
  - lib/types.ts
  - lib/lifecycle/transitions.ts
  - lib/lifecycle/removal.ts
  - lib/lifecycle/restore.ts
  - lib/odd/tags.ts
  - lib/merge-cycle.ts
verified: f060f31
status: current
---

# States

## Workspace lifecycle

```mermaid
stateDiagram-v2
    [*] --> intent: create intent journaled
    intent --> active: git worktree created and marked created
    intent --> failed: creation failure recorded
    active --> suspended: suspend transition
    suspended --> active: resume transition
    active --> archived: archive or force removal records recovery revision
    archived --> active: restore from recovery revision or kept branch
    active --> missing: worktree directory disappeared
    archived --> missing: directory disappeared before restore
```

| From | To | Trigger | Guard | Code |
|---|---|---|---|---|
| intent | active | create root/ODD/child workspace | registry + git worktree success | `lib/lifecycle/create.ts`, `odd-workspace.ts`, `sub-workspace.ts` |
| intent | failed | creation error | failure journaled | `lib/lifecycle/create.ts`, `lib/lifecycle/reconcile.ts` |
| active | suspended | suspend API/commands | blockers include active lease, external provenance, pending move/reconciliation | `lib/lifecycle/transitions.ts`, `lib/lifecycle/blockers.ts` |
| suspended | active | resume API/commands | eligible workspace | `lib/lifecycle/transitions.ts` |
| active | archived | archive/close/remove/cleanup/merge-cycle | structural blockers and mode-specific loss guards | `lib/lifecycle/removal.ts`, `lib/cleanup/execute.ts`, `lib/merge-cycle.ts` |
| archived | active | restore closed workspace | recovery revision/branch exists; no foreign directory or uncommitted work | `lib/lifecycle/restore.ts`, `lib/restore.ts` |
| active/archived | missing | directory gone | lifecycle/worktree status read | `lib/lifecycle/workstate.ts`, `lib/lifecycle/reconcile.ts` |

## Panel tags (derived, not persisted)

```mermaid
stateDiagram-v2
    [*] --> active: default
    active --> finished: all ODD tasks done
    active --> close: workspace closed or path removed
    finished --> close: worktree closed or removed
    close --> finished: restored and all ODD tasks still done
    close --> active: restored and ODD tasks still pending
    finished --> active: ODD reopened/pending task
```

- `tagState(close, finished)` yields optional `close`/`finished`; `active` exists only when neither
  other tag applies. `primaryTagState()` leaves the primary checkout untagged (no `active`,
  `finished` or `close`); the panel never counts or chips it (`lib/odd/tags.ts`).
- `workspaceTags` derives `close` from `closed === true || !existsSync(path)` and `finished` from
  `workspaceFinished` parsing the ODD tasks (all tasks done by commit-SHA evidence, legacy Status
  compatibility included); both can coexist and a new pending task withdraws `finished`.

## Auto-close transitions (merge cycle)

| Condition | Effect | Code |
|---|---|---|
| Primary on principal branch, clean, base ref ahead | `git merge --ff-only <base>` fast-forwards primary | `lib/merge-cycle.ts:fastForwardPrimary` |
| ODD tasks all done by commit SHA and work in local main: every branch commit is reachable from local main, or the ODD-listed commit SHAs are ancestors of local main, or worktree HEAD is equivalent by ancestry/merge-tree tree equality; clean/no unbacked ignored artifacts, no active children, no undecided integrations, not bound/current, no live lease/agent status, non-external provenance, no pending move/reconciliation | `removeWorkspace` closes it and it keeps the `close` tag; branch, ODD record and session associations kept | `lib/merge-cycle.ts:runMergeCycle` |
| Any guard fails | Workspace stays active; later cycle rechecks | `lib/merge-cycle.ts` |

## Findings

- `suspended` and `archived` remain core lifecycle states/transitions, but current `/workspace` UI
  lists only active and closed rows with tag counts; historical docs mentioning lifecycle tabs are
  superseded.
- Merge-cycle auto-close requires a finished associated ODD; merged work without an ODD is not
  auto-closed (`lib/merge-cycle.ts`, `tests/pi/merge-cycle.test.ts`).

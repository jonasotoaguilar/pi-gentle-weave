---
title: Isolated delegation — states
owner: TBD
sources:
  - lib/types.ts
  - lib/delegation.ts
  - lib/reconcile/decide.ts
  - lib/cleanup/children.ts
  - lib/lifecycle/child-removal.ts
verified: f060f31
status: current
---

# States

## Delegation execution and integration

```mermaid
stateDiagram-v2
    [*] --> queued: delegation row created for prepared launch
    queued --> running: launch continues / task id attached + continuation marked
    running --> succeeded: native completion succeeds
    running --> failed: native completion fails
    running --> cancelled: canceled completion
    queued --> not_applicable: launch rejected/rolled back or no retained decision needed
    succeeded --> pending: completion capture retains changeset
    failed --> pending: failed result retains changeset when present
    cancelled --> pending: captured result retained when available
    pending --> integrating: candidate_changes(integrate|discard) or panel I/X claims decision
    conflict --> integrating: retry decision over intact retained data
    failed --> integrating: retry decision over intact retained data
    integrating --> merged: integrate applies changes to parent worktree/index
    integrating --> discarded: discard drops retained result
    integrating --> conflict: three-way merge conflict or parent changed/unmerged index
    integrating --> failed: publish/recovery/role precondition failure
    merged --> [*]
    discarded --> [*]
```

| From | To | Trigger | Guard / notes | Code |
|---|---|---|---|---|
| (new) | queued | Fresh worker delegation prepares child | Parent internal/registered root, lease held/free as required, capacity bound, adapter isolation | `lib/delegation.ts`, `lib/lifecycle/sub-workspace.ts` |
| queued | running | Continuation starts / native task attaches | Continuation allowed only with settled/not-integrating state; task id unique | `lib/delegation.ts`, `registry.delegations.attachTask` |
| running | succeeded/failed/cancelled | Gentle Shell completion payload correlated by task id | Execution terminal statuses: `succeeded`, `failed`, `cancelled` | `lib/delegation.ts:correlateCompletion` |
| terminal execution | pending | Completion capture creates retained changeset/integration | Result captured from child worktree; parent not modified; one pending record per delegation | `lib/delegation.ts`, `lib/reconcile/retain.ts` |
| pending/conflict/failed | integrating | `integrateRetained`/`discardRetained` claim integration | Decision lock; delegation not in-flight (`queued`/`running` refused) | `lib/reconcile/decide.ts` |
| integrating | merged | Integrate succeeds and removes child when safe | Parent role protections, three-way merge, journaled publish; parent index updated, no commit | `lib/reconcile/decide.ts`, `publish.ts` |
| integrating | discarded | Discard succeeds | Retained result dropped; child removed when safe | `lib/reconcile/decide.ts` |
| integrating | conflict/failed | Merge conflict, parent changed, publish failure, unmerged index, role violation | Child and retained data stay for inspection; recovery actions available | `lib/reconcile/decide.ts`, `recover.ts` |
| merged/discarded | terminal | Decision completed | Integration final status cannot be decided again; child cleanup handles residual child by rules | `lib/delegation.ts`, `lib/cleanup/children.ts` |

## Lease generation

```mermaid
stateDiagram-v2
    [*] --> free: no lease row
    free --> leased: acquireLease bumps fence generation
    leased --> leased: renew/heartbeat same generation
    leased --> leased: takeover writes higher generation and fences previous owner
    leased --> free: releaseLease (owner or dead-owner cleanup)
    leased --> fenced: holder presents stale generation
```

| Event | Effect | Code |
|---|---|---|
| Acquire | Inserts/increments `lease_fences.generation` and stores owner pid/start marker | `lib/registry/lease.ts` |
| Renew | Matches generation; stale fence throws/reported lost | `lib/registry/lease.ts`, `lib/lease-set.ts` |
| Release | Deletes lease only for matching generation; fence row remains | `lib/registry/lease.ts` |
| Foreign live lease | Blocks write guard and panel session resume; cleanup skips workspace; merge-cycle skips auto-close | `lib/guard.ts`, `lib/cleanup/workspaces.ts`, `lib/merge-cycle.ts`, `lib/tui/component.ts` |

## Findings

- `verify` is currently `untouched` in `defaultConfig.rolePolicies`; historical verify worktrees can
  still exist in registry/cleanup paths, but no new verify isolation is created by default.
- A decision over a `pending`/`conflict`/`failed` integration requires delegation execution not
  `queued`/`running`; an abandoned `queued` launch cannot be decided directly until resolved/continued.
- Cleanup `force` discards retained integrations of force-removed roots and cascades child removal,
  but live-session children and live roots are protected and excluded even in force.

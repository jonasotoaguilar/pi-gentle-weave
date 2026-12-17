---
title: Isolated delegation — data model
owner: TBD
sources:
  - lib/registry/schema.ts
  - lib/types.ts
  - lib/registry/registry.ts
verified: f060f31
status: current
---

# Data model

```mermaid
erDiagram
    REPOSITORIES ||--o{ WORKSPACES : contains
    WORKSPACES ||--o{ WORKSPACES : parent_of
    WORKSPACES ||--o{ DELEGATIONS : parent_or_child
    DELEGATIONS ||--o{ INTEGRATIONS : retains
    WORKSPACES ||--o{ INTEGRATIONS : child_or_parent
    WORKSPACES ||--o{ SNAPSHOTS : captures
    WORKSPACES ||--o| LEASES : held_by
    WORKSPACES ||--o| LEASE_FENCES : fences
    DELEGATIONS ||--o| SNAPSHOTS : base_snapshot
    DELEGATIONS ||--o| LEASES : launching_session

    DELEGATIONS {
        text id PK
        text attempt_id
        text task_id
        text role
        text parent_workspace_id FK
        text child_workspace_id FK
        text base_snapshot_id FK
        text execution_status
        text integration_status
        text launching_session_id
        text task_label
        int created_at
        int updated_at
    }
    INTEGRATIONS {
        text id PK
        text workspace_id FK
        text delegation_id FK
        text status
        text source_revision
        text target_revision
        int created_at
        int updated_at
    }
    SNAPSHOTS {
        text id PK
        text workspace_id FK
        text tree_hash
        text commit_hash
        text head_revision
        int created_at
    }
    LEASES {
        text workspace_id PK
        text owner_session_id
        int owner_pid
        text owner_start_marker
        int generation
        int acquired_at
        int heartbeat_at
    }
    LEASE_FENCES {
        text workspace_id PK
        int generation
    }
```

## Data dictionary

| Field | Type | Meaning | Valid values / notes | Written by |
|---|---|---|---|---|
| `delegations.id` | text UUID | Durable delegation identity | unique | `registry.delegations.create` |
| `delegations.attempt_id` | text UUID | Attempt identity for one delegated run | unique-ish per record | registry |
| `delegations.task_id` | text/null | Native task id from the delegation tool; used to correlate completions | nullable, unique partial index | `attachTask`, `attachNativeTaskId` |
| `delegations.role` | text | Role classification from adapter metadata | `worker`, `verify`, `explore`, `unknown` | `lib/roles/classify.ts` |
| `delegations.parent_workspace_id` | text FK | Root or external parent workspace | existing workspace id | delegation coordinator |
| `delegations.child_workspace_id` | text FK/null | Isolated child workspace | `workspaces.kind` worker/verify or null | `attachChild`, lifecycle create |
| `delegations.base_snapshot_id` | text FK/null | Snapshot of parent base/content at preparation | snapshot id or null | `delegation.ts` |
| `delegations.execution_status` | text | Agent run outcome | `queued`, `running`, `succeeded`, `failed`, `cancelled` | launch/continuation/completion correlation |
| `delegations.integration_status` | text | Result decision state | `not_applicable`, `pending`, `integrating`, `merged`, `conflict`, `failed`, `discarded` | completion/decide |
| `delegations.launching_session_id` | text/null | Pi session that launched the delegation; ties primary-session reconciliation | session id or null | delegation coordinator (migration v2) |
| `delegations.task_label` | text/null | Short task/label name displayed for candidate rows | up to 48 chars from launch label/task prompt | `delegationTaskLabel`, launch create (migration v4) |
| `integrations.id` | text UUID | Durable integration identity | unique | `registry.integrations.create` |
| `integrations.workspace_id` | text FK | Child workspace holding the retained result | workspace id | retain/decide |
| `integrations.delegation_id` | text FK/null | Owning delegation | delegation id or null | retain |
| `integrations.status` | text | Decision/workflow status | `not_applicable`, `pending`, `integrating`, `merged`, `conflict`, `failed`, `discarded` | `decideIntegration`/reconcile |
| `integrations.source_revision` | text/null | Parent revision the result was based on/targeted source | commit id or null | retain/decide |
| `integrations.target_revision` | text/null | Parent revision observed for integration target | commit id or null | reconcile publish |
| `snapshots.tree_hash` | text | Git tree object id of captured state | tree id | `lib/git/snapshot.ts` |
| `snapshots.commit_hash` | text | Commit pinning the tree on a private ref | commit id | snapshot capture |
| `snapshots.head_revision` | text/null | HEAD commit at capture time | commit id or null | snapshot capture |
| `leases.workspace_id` | text PK/FK | Workspace with exclusive writer lease | one lease row per workspace | `lib/registry/lease.ts` |
| `leases.owner_session_id` | text | Session owning the lease | session id | acquire/takeover/renew |
| `leases.owner_pid` | int | Owning process id | positive int | acquire |
| `leases.owner_start_marker` | text/null | Process start marker to detect PID reuse | platform marker or null | `processStartMarker` |
| `leases.generation` | int | Monotonic fence generation for this owner | integer incremented on acquire | lease API |
| `leases.heartbeat_at` | int | Last heartbeat time | epoch ms | heartbeat/renew |
| `lease_fences.generation` | int | Last generation ever issued for workspace, survives release | integer | lease API |
| `workspaces.parent_workspace_id` | text FK/null | Parent root workspace of a child | workspace id or null | sub-workspace create |
| `workspaces.kind` | text | `root`, `worker`, `verify` | enum | create/child create |

## Retention and ids

- Changesets are retained by default (`retention.keepChangesets: true`, `maxConcurrentChildren: 4` in
  `defaultConfig`); no automatic changeset garbage collection/TTL is implemented beyond explicit
  discard/cleanup (`TBD (owner: maintainers)` for any future retention policy).
- Snapshots keep commits reachable through private refs `refs/pi-workspaces/snapshots/<snapshotId>`
  and changesets under `refs/pi-workspaces/changesets/<changesetId>` (`docs/architecture.md`,
  `lib/git/snapshot.ts`).
- All ids are opaque strings generated by `lib/ids.ts`; no PII/secrets are stored in delegation or
  integration rows. `task_label` stores a short label derived from user/task text and should be
  treated as potentially content-bearing metadata.

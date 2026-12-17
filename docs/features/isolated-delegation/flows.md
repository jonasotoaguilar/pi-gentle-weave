---
title: Isolated delegation — flows
owner: TBD
sources:
  - lib/delegation.ts
  - lib/adapter/**
  - lib/reconcile/**
  - lib/tool-reconcile.ts
  - lib/tui/actions.ts
  - lib/lifecycle/child-removal.ts
verified: 29cfa1e
status: current
---

# Flows

## Worker launch interception and rollback

```mermaid
sequenceDiagram
    autonumber
    actor M as Model
    participant P as Pi host
    participant E as extension tool_call hook
    participant R as roles/policy + adapter
    participant D as delegation.ts
    participant L as lifecycle/sub-workspace.ts
    participant G as Git worktree
    M->>P: subagent_run(agent, task, mode, workspace_root?)
    P->>E: tool_call event
    E->>R: classify role + resolve policy
    alt worker and isolation enabled
        E->>D: interceptDelegation(state, toolName, toolInput, toolCallId, host)
        D->>D: validate parent/primary/lease/capacity; bookkeeping
        D->>L: create/reuse child workspace under .workers/<id>
        L->>G: git worktree add + provisioning
        L->>L: register child + delegation row (queued) + base snapshot
        D-->>E: rewritten input with child workspace_root (delegationId/plan)
        Note over D,P: Child remains a candidate only; no session-worktree registration in Gentle Shell
        E-->>P: allow tool with rewritten input
        P-->>E: tool_result (native task id or admission rejection)
        alt admitted
            E->>D: attachNativeTaskId (taskId recorded)
        else rejected before native task
            E->>D: rollbackRejectedLaunch (remove child/rows, keep shared parents)
        end
    else verify/explore/unknown
        E-->>P: leave launch untouched
    end
```

Lease acquisition failure or unbound primary block write-capable launches before any child/row is
created (`lib/delegation.ts`, `lib/guard.ts`). `workspace_root` validation and branch/lease checks
stay in one coordinator to avoid concurrent parent writes.

## Completion, retention and candidate decision

```mermaid
sequenceDiagram
    autonumber
    participant P as Pi host
    participant E as extension tool_result/message_end
    participant D as delegation.ts
    participant R as reconcile/retain.ts + git
    participant REG as registry
    participant U as Developer
    participant T as candidate_changes tool or /workspace panel
    participant C as reconcile/decide.ts
    participant G as Git parent + child
    P->>E: tool_result or gentle-agents.result message
    E->>D: correlateCompletion(task id, payload)
    D->>REG: find delegation by native task id; record terminal execution
    D->>D: capture worker result (base vs result trees, changed paths)
    D->>R: retain changeset/snapshot + create integration pending
    R-->>REG: integration pending, delegation integrationStatus pending
    D-->>U: completion block naming candidate id + child path + candidate_changes
    U->>T: inspect candidate; choose integrate or discard
    T->>C: integrateRetained or discardRetained(integrationId)
    C->>REG: claim integration as integrating under locks
    alt integrate succeeds
        C->>G: index-free three-way merge into parent worktree+index (no commit)
        C->>REG: mark merged; remove child when safe
    else discard succeeds
        C->>REG: mark discarded; remove child when safe
    else conflict/failure/child changed
        C-->>REG: mark conflict/failed or relinquish claim; keep child and retained data
    end
    C-->>U: result summary (status, changed paths, child kept/removed; no commit claim if refused)
```

- Retaining one result replaces/never duplicates pending integration per delegation; a completion during
  an in-flight `integrating` decision is refused rather than recaptured (`lib/delegation.ts`).
- Integrate never commits, never moves parent `HEAD`, and preserves unrelated parent changes; a
  conflict/failed decision leaves the child directory and changeset intact (`lib/reconcile/decide.ts`).
- The tool path enforces root-parent/launching session authorization and requires the tool result from
  the root parent; the panel path allows user decisions from any session via `/workspace` actions.
- `candidate_changes` is exposed only through codemode (`lib/tool-reconcile.ts`) with `integrate` and
  `discard` actions; `inspect` is not an action (use the completion block/panel `/files` inspect).

## Child cleanup and cascade

```mermaid
sequenceDiagram
    autonumber
    participant U as Developer or cleanup plan
    participant CL as cleanup/children.ts
    participant EX as cleanup/execute.ts
    participant CR as lifecycle/child-removal.ts
    participant W as cleanup/workspaces.ts
    U->>EX: confirm cleanup plan
    EX->>W: revalidate root plan (live sessions, live child, blockers)
    EX->>CL: plan/revalidate children (delegation settled, no live lease/session, counted inodes)
    alt child removable
        EX->>CR: removeChildWorkspace (force only when plan force)
        CR->>CR: verify identity/tree, discard/mark integrations when force, delete worktree/refs
    else child protected/orphan without settlement or live session
        EX-->>U: skip with reason; leave worktree on disk
    end
    alt root removable and no live isolated child
        EX->>W: remove root workspace (force cascades remaining children)
    else root live or has live child
        EX-->>U: skip root; totals excluded it
    end
```

Cleanup never deletes session records; close/force-close preserves branches, ODD record and session
associations. Force cleanup skips any worktree with a live session (zero/other session heartbeat with
live pid) even when dirty and excludes it from totals; a live child also protects its parent root
(`lib/cleanup/workspaces.ts`, `lib/cleanup/children.ts`, `lib/cleanup/execute.ts`).

---
title: ODD worktrees — flows
owner: TBD
sources:
  - lib/odd-route.ts
  - lib/lifecycle/odd-workspace.ts
  - lib/session/**
  - lib/merge-cycle.ts
  - lib/restore.ts
  - lib/lifecycle/restore.ts
verified: f060f31
status: current
---

# Flows

## ODD write creates or reuses a worktree

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer
    participant P as Pi host
    participant E as pi-workspaces extension
    participant R as odd-route.ts
    participant L as lifecycle/odd-workspace.ts
    participant G as Git worktree
    participant S as session routing
    U->>P: write/edit an ODD under odd/tasks/ from primary session
    P->>E: tool_call hook
    E->>R: routeOddWrite(state, toolName, toolInput, cwd, host)
    alt primary/unbound session targets an ODD
        R->>L: createOrReuseOddWorkspace(oddPath)
        L->>G: git worktree add -b <branch> <root layout path>
        L->>L: provision allowlist and node_modules strategy
        L->>L: persist workspace primaryOdd/activeOdd ownership
        R->>E: redirect tool input; applyOddIdentity; announce custom message
        R-->>U: notice path and branch (odd-worktree message)
        P->>E: agent_settled event
        E->>S: bind/move conversation into workspace at safe boundary
    else existing ODD owner workspace
        R->>L: reuse owner workspace and route write there
    end
```

## Restore closed workspace

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer
    participant W as /workspace component
    participant A as actions.ts
    participant R as lib/restore.ts
    participant L as lifecycle/restore.ts
    participant G as Git
    U->>W: Enter on closed row
    W->>W: short confirmation in header; Enter confirm
    W->>A: restoreWorkspace(workspaceId)
    A->>R: restoreWorkspaceWithRuntime(state, workspaceId)
    R->>L: restore from recorded recovery revision or kept branch
    L->>G: recreate worktree/branch path and validate identity marker
    L->>L: clear closed flag, lifecycle active, journal workspace_restore
    L-->>W: ok; active row shows ODD and sessions preserved
```

## Merge cycle and auto-close

```mermaid
sequenceDiagram
    autonumber
    participant E as extensions/pi-workspaces.ts
    participant M as merge-cycle.ts
    participant G as Git
    participant R as registry
    E->>M: session_start force+fetch / bash merge tool_result force+fetch
    M->>G: git fetch --prune on primary
    M->>G: resolve local principal branch and default base ref
    M->>G: fast-forward primary when on principal branch and clean
    loop active root workspaces with bounded concurrency
        M->>R: inspect workspace, children, integrations, lease
        M->>G: rev-parse HEAD, work state, merge-base or merge-tree
        alt finished ODD, contained in local main, all guards pass
            M->>R: removeWorkspace(acknowledgeUniqueCommits)
            M-->>E: outcome.removed -> notify once
        else protected, dirty, not merged, or unfinished
            M-->>M: skip workspace; leave untouched
        end
    end
    Note over M: non-forced checks reuse a per-project 5-minute TTL window
```

Fetch/fast-forward failures are best effort (`allowFailure`); a refused removal leaves the workspace
for a later cycle (`lib/merge-cycle.ts`). `bashMayHaveMerged` matches merge-like shell commands
(`merge`, `pull`, `rebase`, `cherry-pick`, `worktree`, `reset`) and forces fetch plus cycle
immediately after that bash tool result; session start also fetches. Close and reopen remains the
ODD panel refresh path (there is no `r` reload key).

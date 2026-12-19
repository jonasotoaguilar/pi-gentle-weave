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
    E->>M: session_start force+fetch / merge tool_result force+fetch
    E->>M: periodic 60s non-forced fetch while session is open (detached, cleared on close)
    M->>G: git fetch --prune on primary
    M->>G: resolve local principal branch and default base ref
    M->>G: fast-forward primary when on principal branch and tracked-clean (untracked alone ok)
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
for a later cycle (`lib/merge-cycle.ts`). `toolInputMayHaveMerged` forces fetch plus cycle
immediately after a tool result that may have moved a ref: a direct native `bash` call keeps the
broad word scan (`merge`, `pull`, `rebase`, `cherry-pick`, `worktree`, `reset`), and any other
tool — a wrapped/nested invocation such as a `codemode` call whose code runs
`tools.bash({command: "gh stack merge ..."})` — forces only when one of its input strings carries
an actual merge-like command (`gh pr/stack merge`, `git merge/pull/rebase/cherry-pick/worktree/reset`),
so unrelated tool inputs never force a fetch. Session start also fetches, and while the session
stays open a periodic timer (60 seconds by default, detached with `unref`, injectable through
extension options for tests, cleared on shutdown/restart/closeState and guarded by state identity)
runs the cycle non-forced with fetch, so the per-project 5-minute TTL gates real work while a PR
merged on the remote still updates local main without a new session, a manual pull or a specific
tool event; a session that started outside Git gets the timer too and scans every registered
project read-only. Fast-forward of the primary requires the principal branch with no tracked
dirty/conflicted paths: untracked files alone do not block it — `git merge --ff-only` refuses
safely, leaving the checkout and the untracked file untouched, when an untracked path would be
overwritten, and non-colliding untracked files survive a successful fast-forward. Close and
reopen remains the ODD panel refresh path (there is no `r` reload key).

---
title: Workspace lifecycle — flows
owner: TBD
sources:
  - lib/lifecycle/**
  - lib/provision/**
  - lib/session/**
  - lib/cleanup/**
  - lib/merge-cycle.ts
  - lib/guard.ts
verified: f060f31
status: current
---

# Flows

## Workspace creation with provisioning

```mermaid
sequenceDiagram
    autonumber
    actor C as Caller (ODD route, manual, delegation, adopt)
    participant R as registry
    participant G as Git
    participant P as provision modules
    participant M as markers + locks
    C->>R: createIntent (state=intent) + journal start
    C->>M: acquire repo/parent locks
    C->>G: git worktree add -b <branch> <layout path>
    C->>P: copy allowlist privately; prepare dependency dirs
    P->>P: strategy symlink (real dir of per-entry symlinks) / clone / private
    P-->>C: marker only in new worktree; never modify source files
    C->>M: write repo-id/workspace-id identity markers
    C->>R: markCreated lifecycle active/provisional + journal complete
    alt failure
        C->>R: record failed journal/workspace or rollback; leave no partial claim
    end
```

Provisioning defaults are configurable (`docs/configuration.md`); an allowlisted file copied into a
worktree is a private dereferenced copy, and a source symlink is never shared into the new tree
(`lib/provision/*`, `tests/core/lifecycle/provisioning-boundaries.test.ts`).

## Write guard and lease enforcement

```mermaid
sequenceDiagram
    autonumber
    actor A as Agent/model
    participant E as extension tool_call hook
    participant G as guard.ts
    participant L as lease-set.ts
    participant H as odd-route.ts
    A->>E: tool_call (write/edit/bash/read family)
    E->>E: degraded mode? skip ODD route/adoption when adapter missing
    E->>H: routeOddWrite first for ODD targets
    alt ODD write routed
        H-->>E: block or redirected input for routed call
    else not routed
        E->>G: evaluateWriteGuard(binding, hasLease, branch facts, protected paths, input)
        G-->>E: null allow or {block:true, reason}
        alt blocked
            E-->>A: refusal naming primary/lease/unsupported case
        else allowed
            E->>L: renew leases on tool_call/heartbeat path
            E-->>A: tool runs
        end
    end
```

The primary checkout blocks write-family tools on its principal branch/unknown and allows
non-principal branch cases per guard logic; managed workspaces require the session's lease and reject
stale generations (`lib/guard.ts`, `lib/registry/lease.ts`, `tests/pi/guard.test.ts`). Bash calls
pass through the heuristic analyzer in `lib/bash-writes.ts`: redirections, chains, heredocs, file
utilities, mutating git commands and literal inline Python/Node writes that target a protected root
are blocked with the same binding/branch decisions, while read-only commands, unknown plugins/CLIs
and commands that only download are never blocked. Dynamic targets the analyzer cannot resolve stay
a documented limitation. Branch facts come from `lib/git/branch-state.ts`: `.git/HEAD` is read
directly per tool call (following a `gitdir:` file for linked worktrees) and only the principal
branch is cached, so branch switches made outside Pi are seen on the next call, detached/unreadable
HEAD keeps failing closed, and worktree sessions never run branch-dependent checks. Adoption by
effect registers externally created worktrees via session/tool scanning (`lib/adoption.ts`,
`extensions/pi-workspaces.ts`).

## Session discovery and binding

```mermaid
sequenceDiagram
    autonumber
    participant S as Pi session_start bootstrap
    participant D as discovery.ts
    participant REG as registry sessions/associations
    participant R as session route/bind
    S->>D: discoverProjectSessions(sessionDir from flag/settings/env)
    D->>D: validate whole batch before writes
    alt existing session file
        D->>REG: insert session + association only if new/duplicate -> collision report
    else invalid/missing directory
        D-->>S: quiet skip reason surfaced by /workspace diagnostics
    end
    S->>R: route ODD/primary session binding
    R->>REG: session_workspaces association / intended identity journal
    R-->>S: conversation may switch only at safe boundary (agent_settled / explicit switch)
```

Discovery never overwrites existing records or deletes files; a failed batch removes added rows via
`registry.sessions.removeMany(ids)` in one transaction (`lib/discovery.ts`, `docs/architecture.md`).

## Close, restore and cleanup

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer (/workspace close/cleanup)
    participant C as tui/component.ts + actions.ts
    participant P as cleanup/preview
    participant E as cleanup/execute
    participant L as lifecycle/removal.ts + restore.ts
    participant V as agent-status + leases
    U->>C: C scope/mode or X close confirm
    C->>P: previewCleanup / previewWorktreeRemoval (liveSessionPaths)
    P->>V: inspect fenced leases + fresh agent-status entries with live pid
    P-->>C: totals/summary (live-session roots+children excluded, not removable)
    alt zero removable
        C-->>U: short notice; no confirmation; nothing executed
    else has removable
        C-->>U: short header summary; Enter confirm / Esc cancel
        C->>E: executeCleanup(preview, mode, liveSessionPaths)
        E->>P: revalidate each candidate under locks
        E->>L: remove child/root (force only for force plan)
        L->>L: keep branches, ODD, session associations; mark closed/archived
    end
```

Close/force close keeps session records and associations, ODD metadata and branches; `X close` is
hidden and refused for any workspace with a live session. Restore runs from the recorded recovery
revision or kept branch and refuses unsafe/foreign/missing targets (`lib/lifecycle/removal.ts`,
`restore.ts`, `lib/restore.ts`, `tests/core/lifecycle/removal.test.ts`,
`tests/core/cleanup/force.test.ts`).

## Merge cycle

See [ODD worktrees flows](../odd-worktrees/flows.md#merge-cycle-and-auto-close): per-project shared
window (TTL 5 minutes for non-forced calls), forced fetch at `session_start` and after a tool_result
that may have merged (direct native `bash`, or a wrapped/nested input such as a `codemode` call
carrying `gh pr/stack merge` or `git merge/pull/rebase/cherry-pick/worktree/reset`), plus a
periodic auto-refresh: while a session is open a detached (`unref`), injectable 60-second timer
re-runs the cycle non-forced with fetch — the TTL still gates real work, the timer is cleared on
shutdown/restart/closeState, and a session started outside Git still scans every registered
project read-only, so a PR merged on the remote fast-forwards local main with no new session or
manual pull. The primary fast-forwards from its principal branch when it has no tracked
dirty/conflicted paths: untracked files alone do not block it (`git merge --ff-only` refuses
safely, leaving the checkout untouched, when an untracked path would be overwritten, and
non-colliding untracked files survive), and auto-close retires merged finished ODD worktrees
passing all guards (`lib/merge-cycle.ts`, `extensions/pi-workspaces.ts`).

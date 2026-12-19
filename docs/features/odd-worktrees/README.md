---
title: ODD worktrees — README
owner: TBD
sources:
  - lib/lifecycle/odd-workspace.ts
  - lib/odd-route.ts
  - lib/odd/**
  - lib/session/**
  - lib/tui/odd.ts
  - lib/merge-cycle.ts
  - extensions/odd.ts
  - lib/odd-panel/**
verified: f060f31
status: current
---

# ODD worktrees

ODD-first workspaces tie a root Git worktree to a feature document under `odd/tasks/<name>.md`: writing
the ODD from a primary session routes the write into a workspace named from the ODD, records the ODD
on the workspace, associates/moves the session, and later derives the `finished` panel tag when tasks
complete or the worktree retires.

## Components (C4 level 3)

```mermaid
flowchart TB
    write["Write tool call from primary session"] --> route["odd-route.ts<br/>routeOddWrite"]
    route --> create["lifecycle/odd-workspace.ts<br/>createOrReuseOddWorkspace"]
    create --> layout["naming/layout.ts<br/>root slug + branch"]
    create --> provision["provision/*<br/>allowlist + node_modules strategy"]
    create --> reg[("registry workspaces<br/>primaryOdd/associatedOdds/activeOdd")]
    route --> identity["applyOddIdentity + announce<br/>custom message pi-workspaces.odd-worktree"]
    route --> session["session/route,bind,move<br/>associate/move conversation"]
    reg --> tags["odd/tags.ts + odd/completion.ts<br/>in progress/finished"]
    reg --> merge["merge-cycle.ts<br/>fetch + fast-forward + auto-close"]
    reg --> panel["/workspace ODD facts + o opens /odd"]
    reg --> reader["/odd all-worktrees reader"]
    tags --> panel
    tags --> merge
```

| Component | Responsibility | Code |
|---|---|---|
| ODD write router | Detects ODD writes from a primary/unbound session, creates/reuses the ODD workspace, redirects tool input, announces the path/branch custom notice, and defers session movement to `agent_settled`. | `lib/odd-route.ts`, `extensions/pi-workspaces.ts` |
| ODD workspace lifecycle | Validates canonical `odd/tasks/<name>.md`, derives slug/name from the ODD path, creates or reuses one owner workspace per repository+ODD, persists ODD refs, journals creation. | `lib/lifecycle/odd-workspace.ts`, `lib/naming/*`, `lib/lifecycle/create.ts` |
| Provisioning | Applies default dotenv allowlist and dependency directory handling (`nodeModules: "symlink"` as a real directory of per-entry symlinks, fallback clone then private) to new root/ODD/worker worktrees. Defaults are defined in `lib/provision/allowlist.ts` and `lib/provision/dependency-dirs.ts`. | `lib/provision/*`, `lib/config.ts` |
| ODD parser and tags | Parses title, specs, logs, current bullet tasks and legacy task tables; a task is done by commit-SHA evidence (legacy Status `done` compatibility documented in `data.md`); `workspaceTags` derives the core finished/close states; the panel renders tags `in progress`/`finished` (primary checkout always in progress; a finished ODD returns to in progress when a new task is added; a closed worktree shows the warning line `close worktree path removed (enter to restores)` below `path` in its detail). | `lib/odd/parse.ts`, `lib/odd/paths.ts`, `lib/odd/tags.ts`, `lib/odd/completion.ts` |
| Session routing | Associates conversations with workspace/ODD, creates routed session files with cwd in the workspace, moves/restores sessions at safe boundaries, refuses silent wrong-workspace resume. | `lib/session/route.ts`, `lib/session/bind.ts`, `lib/session/move.ts`, `lib/session/restore.ts`, `lib/routing.ts` |
| Auto-retirement | Merge cycle scans every registered project (forced async on session start and after merge-like bash commands; non-forced calls reuse a 5-minute per-project window), fetches/prunes, fast-forwards a clean primary on its principal branch, and auto-closes merged finished root workspaces: all ODD tasks carry commit SHAs, and the branch commits, ODD-listed commit hashes or worktree tree match the freshest principal ref (local principal when safely fast-forwarded, otherwise `origin/<principal>`), passing every guard (no live session/lease, active children, dirty tree, unbacked ignored files, undecided integrations, pending move/reconciliation). Closed worktrees carry no close tag; their detail shows `close worktree path removed (enter to restores)` below `path`. | `lib/merge-cycle.ts` |
| Panel surfaces | `/workspace` shows ODD path, task progress, tags and `o` opens `/odd`; `/odd` lists documents across every worktree with origin labels, fixed header stats, task status markers and term search. | `lib/tui/loader.ts`, `lib/tui/odd.ts`, `lib/tui/view.ts`, `extensions/odd.ts`, `lib/odd-panel/*` |

## Depends on / used by

- Uses: Git CLI runner, registry tables (`repositories`, `workspaces`, `sessions`,
  `session_workspaces`, `journal`), naming/layout modules, provisioning, lifecycle removal/restore,
  agent-status and leases for auto-close guards.
- Used by: `extensions/pi-workspaces.ts` hooks, `/workspace` panel actions (`o`, restore, close),
  `/odd` reader, cleanup and merge-cycle.

## See also

[Data](data.md) · [States](states.md) · [Flows](flows.md) · [Workspace panels](../workspace-panels/README.md) · [Glossary](../../glossary.md)

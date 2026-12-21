---
title: Containers (C4 level 2)
owner: TBD
sources:
  - package.json
  - extensions/pi-workspaces.ts
  - extensions/files.ts
  - extensions/odd.ts
  - lib/**
verified: f060f31
status: current
---

# Containers

The package is a single loadable Pi extension container with no server process, no build step, and
no external service dependency. Pi loads three TypeScript entry points declared in `package.json`:
`extensions/pi-workspaces.ts`, `extensions/files.ts`, and `extensions/odd.ts`. All durable state is
local: a SQLite registry, Git worktrees/refs, lock files, and optional filesystem config/debug log.

```mermaid
flowchart LR
    user(["Developer"])
    subgraph pi["Pi host process"]
        ext["<b>pi-gentle-weave extension</b><br/>extensions/pi-workspaces.ts<br/>extensions/files.ts<br/>extensions/odd.ts<br/>extensions/chained-pr.ts"]
        core["Pure core modules<br/>lib/lifecycle, lib/odd, lib/reconcile,<br/>lib/delegation, lib/cleanup, lib/provision"]
        tui["TUI & commands<br/>lib/tui, lib/files, lib/odd-panel,<br/>lib/commands, lib/manager"]
        registry[("SQLite registry<br/>registry.db")]
        locks[("Lock files + debug log<br/>stateDir")]
    end
    gs["Gentle Shell<br/>delegation + agent-status"]
    git[("Git repositories<br/>worktrees + private refs")]
    config[("Pi settings + session files<br/>+ agent-status JSON")]
    user -->|"Keys / commands"| tui
    tui --> core
    ext --> core
    ext --> gs
    core --> registry
    core --> git
    core --> config
    tui --> registry
    ext --> locks
    core --> locks
```

| Container / component | Technology | Responsibility | Code | Deployed as |
|---|---|---|---|---|
| Main extension entry | TypeScript ESM, Pi extension API | Session bootstrap, hooks (tool_call/tool_result/message_end/context/session events), write guard, ODD routing, delegation interception/correlation, `candidate_changes`, `/workspace`, `/workspace-status`, shortcuts, merge-cycle trigger. | `extensions/pi-workspaces.ts`, `lib/bootstrap.ts`, `lib/guard.ts`, `lib/odd-route.ts`, `lib/delegation.ts`, `lib/commands.ts` | Loaded by Pi from `package.json` `pi.extensions` |
| Files extension entry | TypeScript ESM, Pi extension API | `/files` command and `alt+p` shortcut; scope chooser (main + root worktrees, never candidate children), picker/preview/annotator/insertion, internal direct-target open for candidate inspection. | `extensions/files.ts`, `lib/files/*`, `lib/extension-support/files-seams.ts` | Loaded by Pi |
| ODD extension entry | TypeScript ESM, Pi extension API | `/odd` command and `alt+o` shortcut; all-worktrees reader, markdown rendering, fixed stats header, task status markers, origin labels, search, session ODD association tracking. | `extensions/odd.ts`, `lib/odd-panel/*`, `lib/extension-support/odd-session.ts` | Loaded by Pi |
| Workspace TUI | TypeScript + `@earendil-works/pi-tui` (`ctx.ui.custom`, `matchesKey`) | Two-pane `/workspace` manager: loader, pure renderer, key handling, actions, candidates tabs, tags/filter/search, notices/confirmations, `/odd`/`/files` handoffs. | `lib/manager.ts`, `lib/tui/*`, `lib/commands.ts` | In-process overlay |
| Lifecycle and workspace core | TypeScript, `node:fs`, Git CLI via `lib/git/runner.ts` | Create/adopt/route/restore/close/remove root and child worktrees, naming/layout, provisioning, tags, session association/binding, contracts and locks. | `lib/lifecycle/*`, `lib/naming/*`, `lib/session/*`, `lib/provision/*`, `lib/odd/*`, `lib/restore.ts`, `lib/routing.ts` | In-process library |
| Delegation + reconciliation core | TypeScript, Git CLI, node:sqlite | Role classification/policies, Gentle Shell adapter intercept/correlate/continuation, delegate launch rollback, changeset retention, three-way reconcile/publish/recovery, candidate decisions, cleanup of children. | `lib/adapter/*`, `lib/roles/*`, `lib/delegation.ts`, `lib/reconcile/*`, `lib/tool-reconcile.ts`, `lib/cleanup/*` | In-process library |
| Durable registry | SQLite (`node:sqlite`), schema version 4 | Repositories, workspaces, sessions/associations, snapshots, delegations (including `task_label`), integrations, leases/fences, journal. | `lib/registry/schema.ts`, `lib/registry/registry.ts`, `lib/registry/lease.ts`, `lib/registry/lock.ts` | `<stateDir>/registry.db` (default `~/.pi/workspaces`, override `PI_WORKSPACES_STATE_DIR`) |
| Git working state | Git worktrees, branches, private refs | Root worktrees under `<parent>/.pi-worktrees/<project>/<slug>-<short-id>`; worker children under `.../.workers/<id>`; snapshots/changesets pinned on `refs/pi-workspaces/*`. | `lib/git/*`, `lib/lifecycle/*`, `lib/naming/layout.ts` | Local clone |
| Filesystem support state | JSON/Markdown files | Pi settings (`piWorkspaces`), Pi session files, Gentle Shell `agent-status/*.json`, lock files <stateDir>/locks, optional `debug.log`. No secrets are written by the registry/debug log; provisioning copies allowlisted files privately into worktrees. | `lib/config.ts`, `lib/agent-status.ts`, `lib/observability/index.ts`, `lib/provision/*` | Local user home / repository |

## Deployment and runtime shape

- Single host process: Pi loads the three extension entries directly as TypeScript (`node >= 22.19`, no build step), with peer dependencies on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` (`package.json`).
- No network listener or background daemon; Git operations run through the async/bounded runner (`lib/git/runner.ts`) and optional merge-cycle fetch uses the user's configured remote.
- Worker isolation is a Git worktree plus a writer lease, not OS/container virtualization (`lib/lifecycle/sub-workspace.ts`, `lib/registry/lease.ts`).
- See [deployment](#deployment) in repository release docs: npm Trusted Publishing is tag-driven (`docs/releasing.md`), currently pre-release.

## Open questions

- Exact host deployment story for multi-platform support is `TBD (owner: maintainers)`; README marks Linux first and other platforms unvalidated.
- Performance/scale targets for very large repositories are `TBD (owner: maintainers)`; no published SLOs exist in code.

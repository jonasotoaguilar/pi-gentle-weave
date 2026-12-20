---
title: Workspace lifecycle — README
owner: TBD
sources:
  - lib/lifecycle/**
  - lib/provision/**
  - lib/guard.ts
  - lib/session/**
  - lib/discovery.ts
  - lib/cleanup/**
  - lib/merge-cycle.ts
  - lib/registry/**
verified: f060f31
status: current
---

# Workspace lifecycle

Shared lifecycle mechanics that every workspace kind (manual root, ODD root, adopted/external root,
worker/verify child) relies on: creation intent and provisioning, ownership/branch/path naming,
session binding/discovery, writer leases and write guard, guarded removal/close/restore, cleanup plans
and execution, and the merge cycle that keeps local main current.

## Components (C4 level 3)

```mermaid
flowchart TB
    cfg["config.ts + config-host.ts<br/>defaults, settings merge"] --> create["lifecycle/create.ts<br/>intent -> worktree -> created/failed"]
    create --> naming["naming/*<br/>slug, display name, layout, branch"]
    create --> prov["provision/*<br/>allowlist private copies, dependency dirs,<br/>symlink/clone/private strategy"]
    create --> journal[("registry journal<br/>workspace_create/child_create/adopt")]
    create --> markers["identity markers<br/><commonDir>/pi-workspaces/repo-id<br/><gitAdminDir>/pi-workspaces/workspace-id"]
    lease["registry/lease.ts + lease-set.ts<br/>fenced per-workspace lease"] --> guard["guard.ts<br/>write/tool guard"]
    guard --> hooks["property hooks<br/>tool_call, agent_settled, dead-port"]
    session["session/* + discovery.ts + routing.ts<br/>bind, identity, route, move, discover"] --> assoc[("session_workspaces")]
    cleanup["cleanup/preview + execute + children + workspaces<br/>live sessions, clean/force, summaries"] --> removal["lifecycle/removal.ts + restore.ts<br/>close, force cascade, restore"]
    merge["merge-cycle.ts<br/>fetch, ff-only main, auto-close"] --> removal
    removal --> journal
    removal --> assoc
    removal --> git[("Git worktrees/branches")]
```

| Component | Responsibility | Code |
|---|---|---|
| Config + layout | Reads namespaced `piWorkspaces` from Pi settings over defaults; layout root default `.pi-worktrees`, branch/name/branch slug rules. | `lib/config.ts`, `lib/config-host.ts`, `lib/naming/layout.ts`, `docs/configuration.md` |
| Provisioning | On worktree creation copies allowlisted dotenv files privately (never moves source), detects dependency dirs, reuses entries via real directory of symlinks or clone→private fallback; marker only in new tree. | `lib/provision/*`, `lib/lifecycle/create.ts` |
| Registry/journal/locks | SQLite schema v6 tables, journal started/completed/failed/rolled_back operations, repository/parent lock files, fenced writer leases and primary-checkout claims. | `lib/registry/schema.ts`, `registry.ts`, `lock.ts`, `lease.ts`, `primary-claim.ts`, `lib/registry/process.ts` |
| Write/tool guard | Blocks write-family tools in primary checkout principal branch and when session lacks lease in managed workspace; one live session at a time claims primary-checkout writes/branch switches (worktree-only refusal for others) and releases/returns to the principal branch on close or leaving the checkout; heuristic bash analyzer covers detected shell writes and branch switches to protected roots without blocking reads, unknown CLIs or downloads; a cheap branch detector reads `.git/HEAD` per call (cached principal branch) so external branch switches turn branch-dependent checks on/off immediately and worktree sessions never run them; routes ODD writes before guard; the primary checkout's own delegation-parent record (`primary:<repoId>`) is never routed as a managed target so primary-checkout writes always reach the guard. | `lib/guard.ts`, `lib/bash-writes.ts`, `lib/primary-checkout.ts`, `lib/registry/primary-claim.ts`, `lib/git/branch-state.ts`, `lib/odd-route.ts`, `extensions/pi-workspaces.ts` |
| Session binding/discovery | Associates sessions with workspaces/ODD identity, moves routed files at safe boundaries, discovers existing project sessions non-destructively (validated batch, rollback, no overwrite). | `lib/session/*`, `lib/discovery.ts`, `lib/routing.ts` |
| Close/remove/restore | Guarded removal with blockers (external provenance, active lease, active children, pending integration, pending move, unresolved reconciliation); force close cascades children, discards outstanding integrations, preserves branches/sessions/ODD; restore from recorded recovery revision/branch. | `lib/lifecycle/removal.ts`, `child-removal.ts`, `restore.ts`, `blockers.ts`, `lib/restore.ts` |
| Cleanup | Preview/execute scoped clean or force removal of root and child worktrees; live sessions (current or another) and unresolvable state protect even force; totals exclude protected rows; nothing-to-remove exits without confirmation. | `lib/cleanup/*`, `lib/cleanup-host.ts`, `lib/tui/component.ts`, `lib/tui/actions.ts` |
| Merge cycle | Shared 5-minute non-forced window; session start and merge-like bash results force fetch + fast-forward primary + auto-close candidate roots. | `lib/merge-cycle.ts`, `extensions/pi-workspaces.ts` |

## Defaults grounded in code

- `enabled: true`, `strict: true`, `adapter: "auto"`, `layout.root: ".pi-worktrees"`, `relocation.deferred: true`, `naming.baseRef: null`, `retention.keepChangesets: true`, `retention.maxConcurrentChildren: 4`, `debug: false`, `rolePolicies.worker: "isolated_write"`, verify/explore/unknown `"untouched"`, `provisioning.nodeModules: "symlink"` with allowlist/dependencyDirs defaults (`lib/config.ts`, `lib/provision/allowlist.ts`, `lib/provision/dependency-dirs.ts`).
- No network service, no automatic deletion of sessions, no automatic new ODD rename, and no first-prompt routing — ODD writes drive workspace creation (`README.md`, `docs/design.md`).

## Depends on / used by

- Uses: Git CLI runner/ops, SQLite registry, filesystem stateDir/locks, Pi config/session APIs.
- Used by: ODD worktree feature, isolated delegation feature, all three panels and commands, merge-cycle and cleanup.

## See also

[Flows](flows.md) · [ODD worktrees](../odd-worktrees/README.md) · [Isolated delegation](../isolated-delegation/README.md) · [Workspace panels](../workspace-panels/README.md) · [Architecture](../../architecture/c4-containers.md) · [Glossary](../../glossary.md)

---
title: System context (C4 level 1)
owner: TBD
sources:
  - package.json
  - extensions/pi-workspaces.ts
  - extensions/files.ts
  - extensions/odd.ts
  - lib/registry/schema.ts
  - lib/agent-status.ts
verified: f060f31
status: current
---

# System context

pi-gentle-weave is a Pi extension package for the automatic development workflow around a Git
repository. It protects the primary checkout, routes ODD work and worker delegations into managed
Git worktrees, keeps durable state in a local SQLite registry, governs skills and their hooks,
enforces comment standards, publishes single or chained PRs, and exposes TUI panels plus commands
and shortcuts through the Pi host.

```mermaid
flowchart LR
    user(["Developer / orchestrator<br/>Uses Pi terminal"])
    pi["<b>Pi coding agent</b><br/>Host runtime + extension API"]
    ws["<b>pi-gentle-weave</b><br/>Automated development workflow"]
    gs["Gentle Shell<br/>(external plugin/runtime)<br/>Delegation + agent-status"]
    git["<b>Git repository</b><br/>Primary checkout + worktrees<br/>branches, refs, common dir"]
    fs["<b>Local filesystem</b><br/>registry.db, locks, debug log,<br/>config, session files"]
    user -->|"Prompts, keys, /workspace /files /odd"| pi
    pi -->|"Hooks, commands, shortcuts, tools"| ws
    ws -->|"subagent_run / subagent_continue interception,<br/>agent-status heartbeats"| gs
    ws -->|"git CLI: worktree add/remove, snapshot,<br/>merge-tree, fetch, fast-forward"| git
    ws -->|"node:sqlite + fs reads/writes"| fs
    gs -->|"Delegation tool calls and results"| pi
```

| Actor or system | Role | Integration | Owner |
|---|---|---|---|
| Developer / orchestrator | Drives Pi, writes ODD documents, reviews candidates, confirms panel actions. | Pi TUI, `/workspace`, `/files`, `/odd`, `alt+e`/`alt+p`/`alt+o`. | — |
| Pi coding agent | Host runtime providing hooks, commands, shortcuts, tools, session switching, and custom TUI overlays. | Extension API in `manifest`/`package.json` `pi.extensions`, `extensions/*.ts`. | Upstream Pi |
| Gentle Shell | Delegation tool provider and agent-status heartbeat writer. The adapter detects `subagent_run`/`subagent_continue` and reads `agent-status/*.json`. | `lib/adapter/gentle-shell.ts`, `lib/agent-status.ts`. | Upstream Gentle Shell |
| Git repository | Source of worktrees, branches, private refs (`refs/pi-workspaces/*`), merge/snapshot operations. | `lib/git/*`, `lib/lifecycle/gitops.ts`. | Local repository owner |
| Local filesystem / SQLite | Durable registry state, locks, journal, snapshots metadata, config, and Pi session files. | `lib/registry/schema.ts`, `lib/registry/paths.ts`, `lib/configuration` via `lib/config*.ts`. | Local user |
| Remote Git remote | Optional fetch/fast-forward source for merge-cycle auto-update (`git fetch --prune`). | `lib/merge-cycle.ts`. | Repository remote |

## Open questions

- Ownership and support expectations for real Pi/Gentle Shell runtime combinations remain `TBD (owner: maintainers)` beyond the fake-host tests described in [testing.md](../testing.md).
- Scale/latency targets for large repositories and session histories are `TBD (owner: maintainers)`; the code uses bounded async Git reads and concurrency limits rather than published SLOs.

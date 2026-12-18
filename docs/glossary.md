---
title: Glossary
owner: TBD
sources:
  - lib/types.ts
  - lib/registry/schema.ts
  - lib/odd/tags.ts
  - lib/cleanup/workspaces.ts
  - lib/merge-cycle.ts
verified: f060f31
status: current
---

# Glossary

| Term | Meaning | Not to be confused with | In code |
|---|---|---|---|
| Primary checkout | The repository's protected main checkout. Write-family tools are blocked there for versioned targets (all-gitignored targets are allowed), and sessions started there stay unbound until an ODD write creates a routed workspace. | A root workspace worktree | `lib/guard.ts`, `lib/odd-route.ts`, `extensions/pi-workspaces.ts` |
| Root workspace | Persistent managed Git worktree with `kind: "root"` (manual, ODD, adopted, or external provenance). Lives under `<parent>/.pi-worktrees/<project>/<slug>-<short-id>`. | Worker child worktree | `lib/lifecycle/create.ts`, `lib/naming/layout.ts`, `lib/types.ts` |
| Worker child worktree (candidate) | Temporary isolated worktree for a worker delegation (`kind: "worker"`), laid out under `<parent>/.pi-worktrees/<project>/.workers/<id>`. Retained as a candidate while its integration is undecided; never registered as a Gentle Shell session worktree so unapproved edits stay out of shell changes. | Root workspace; Verify worktree | `lib/lifecycle/sub-workspace.ts`, `lib/delegation.ts`, `lib/cleanup/children.ts` |
| Verify worktree | A retained `kind: "verify"` child recorded by the registry/delegation adapter. The current default role policy leaves verify launches untouched (`rolePolicies.verify: "untouched"`), so the plugin creates no new verify worktree by default. | Worker child worktree | `lib/config.ts`, `lib/roles/policy.ts`, `lib/cleanup/children.ts` |
| ODD | A feature document under `odd/tasks/<name>.md` with `# Title`, `## Specs` bullets, a `## Tasks` table, and optionally `## Log`. | The workspace that owns the ODD | `lib/odd/parse.ts`, `lib/odd/paths.ts` |
| ODD worktree | Root workspace created or reused for a specific ODD (`primaryOdd`/`associatedOdds`/`activeOdd` metadata in the workspace record). | The ODD document itself | `lib/lifecycle/odd-workspace.ts`, `lib/odd/completion.ts` |
| Workspace tag | Derived panel state: `active` (default), `finished` (every parsed ODD task is done), `close` (workspace closed or path gone). `close` and `finished` can coexist; the primary checkout is always `active`. | Registry lifecycle field | `lib/odd/tags.ts` |
| Session association | Durable link from a Pi session id to a workspace id and historical cwd (`session_workspaces`). Closing a workspace keeps its associations; a closed session refuses resume until restored. | Session file | `lib/registry/registry.ts`, `lib/session/route.ts` |
| Writer lease | Cross-process exclusive write ownership for one workspace, stored in `leases` and fenced by a monotonic `generation` in `lease_fences`. A foreign live lease blocks panel session opening and cleanup. | Session association; repository lock | `lib/registry/lease.ts`, `lib/lease-set.ts`, `lib/guard.ts` |
| Provisioning | Creating a worktree with ignored allowlisted files copied privately and dependency directories reused/cloned/private according to config. Defaults: `.env`, `.env.*`, `nodeModules: "symlink"`, `provisioning.dependencyDirs` list. | Cleanup; delegation | `lib/provision/*`, `lib/config.ts` |
| Delegation | Registry record (`delegations`) for an intercepted worker (or legacy verify) launch: role, parent/child workspace, attempt/native task id, execution and integration statuses, launching session, and optional task label. | Integration record | `lib/delegation.ts`, `lib/registry/registry.ts` |
| Retained changeset | A captured worker delta (base tree `B`, result tree `W`, changed paths) stored/pinned by private Git refs and referenced by snapshots, while the worker child directory stays retained. | The parent index change after integration | `lib/reconcile/retain.ts`, `lib/git/changeset.ts`, `lib/git/snapshot.ts` |
| Integration | Registry record (`integrations`) connecting a child workspace and optionally a delegation to a decision status (`pending`, `integrating`, `merged`, `conflict`, `failed`, `discarded`, `not_applicable`). Also the three-way reconciliation operation. | Delegation execution status | `lib/registry/registry.ts`, `lib/reconcile/decide.ts` |
| Candidate | A panel row for an undecided retained integration, grouped under its parent root workspace and named from the delegation task label when recorded, otherwise from the child directory/id. In `/files` scope pickers candidates are never listed; inspect opens their worktree directly. | Root workspace | `lib/tui/loader.ts`, `lib/tui/view.ts`, `extensions/files.ts` |
| `candidate_changes` | Codemode-exposed tool for the root parent to `integrate` or `discard` a retained result; the panel exposes the same decisions through `I`/`X` confirmations. Integrating never commits. | `subagent_run` / `subagent_continue` | `lib/tool-reconcile.ts`, `lib/tui/actions.ts` |
| Changeset vs snapshot | Snapshot: commit pinning a captured tree under `refs/pi-workspaces/snapshots/<id>`. Changeset: captured delta between base and result trees used for three-way reconciliation. | Git index/staging | `lib/git/snapshot.ts`, `lib/git/changeset.ts`, `lib/reconcile/types.ts` |
| Recovery revision | Commit recorded on a workspace before archive/close so restore recreates from that exact revision (or the preserved branch); restore never falls back to latest main. | Base revision | `lib/lifecycle/removal.ts`, `lib/lifecycle/restore.ts`, `lib/restore.ts` |
| Closed workspace | Workspace whose worktree path was removed while the registry record, branch, ODD metadata, and session associations remain; represented by `closed: true` and the `close` tag. Sessions appear under the closed workspace until Enter restores it. | Missing lifecycle directory with no close | `lib/lifecycle/removal.ts`, `lib/lifecycle/restore.ts`, `lib/odd/tags.ts` |
| Merge cycle | Shared per-project check: fetch/prune (forced on session start and after merge-like bash results), fast-forward clean primary checkout, and auto-close merged finished root workspaces whose ODD tasks all carry commit SHAs and whose branch commits/ODD commits/worktree are in local main, with safety guards passing; closed rows keep `close`. Non-forced calls reuse a 5-minute project window. | Cleanup | `lib/merge-cycle.ts`, `extensions/pi-workspaces.ts` |
| Cleanup clean / force | `clean` only removes worktrees with no uncommitted changes or outstanding protections; `force` discards dirty changes and cascades isolated children. Both skip workspaces/children with live sessions, and force results are previewed and confirmed. | Close one workspace; auto-close | `lib/cleanup/workspaces.ts`, `lib/cleanup/children.ts`, `lib/cleanup/execute.ts` |
| Pending move | Deferred relocation recorded on a workspace (`pendingMove`) and applied at a safe boundary after prerequisites re-check; unresolved moves block removal/close. | Branch change | `lib/lifecycle/relocate` paths, `lib/lifecycle/reconcile.ts`, `lib/lifecycle/blockers.ts` |
| Agent status | Gentle Shell heartbeat files under `<config home>/agent-status/*.json` (`state`, `pid`, `cwd`, `session`, `updatedAt`), read by the panel for row glyphs and by cleanup/merge-cycle for live-session protection. | Registry session state | `lib/agent-status.ts`, `lib/tui/loader.ts`, `lib/cleanup/workspaces.ts`, `lib/merge-cycle.ts` |
| TUI panels | `/workspace` manager, `/files` changes picker, and `/odd` reader, each backed by a Pi extension entry and pure/render modules under `lib/tui/`, `lib/files/`, `lib/odd-panel/`. | CLI commands | `extensions/pi-workspaces.ts`, `extensions/files.ts`, `extensions/odd.ts` |

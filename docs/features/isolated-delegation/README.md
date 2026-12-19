---
title: Isolated delegation — README
owner: TBD
sources:
  - lib/adapter/**
  - lib/roles/**
  - lib/delegation.ts
  - lib/lifecycle/sub-workspace.ts
  - lib/lifecycle/child-removal.ts
  - lib/reconcile/**
  - lib/tool-reconcile.ts
  - lib/cleanup/children.ts
  - lib/tui/actions.ts
verified: f060f31
status: current
---

# Isolated delegation

The extension wraps Gentle Shell's worker delegation lifecycle: it creates an isolated child Git
worktree for write-capable worker launches, captures the worker's delta on completion as a retained
candidate, and lets the root parent integrate or discard that candidate through three-way
reconciliation. Verify and Explore launches are left untouched by default; this package never
orchestrates agents itself.

## Components (C4 level 3)

```mermaid
flowchart TB
    tool["Gentle Shell tool_call<br/>subagent_run / subagent_continue"] --> adapt["adapter/gentle-shell.ts + adapters/intercept"]
    adapt --> roles["roles/classify.ts + roles/policy.ts<br/>worker=isolated_write; verify/explore=untouched"]
    adapt --> deleg["delegation.ts<br/>decide entries, leases, launch, capture"]
    deleg --> sub["lifecycle/sub-workspace.ts<br/>worker child under .workers/<id>"]
    deleg --> reg[("registry delegations, integrations,<br/>snapshots, leases/leases_fences")]
    tool --> result["tool_result / message_end"]
    result --> corr["delegation.ts: attachTaskId + correlateCompletion"]
    corr --> retain["reconcile/retain.ts + git/changeset/snapshot<br/>retained changeset"]
    retain --> reg
    reg --> panel["/workspace candidates tab<br/>task label, inspect, I/X decisions"]
    reg --> toolc["candidate_changes tool<br/>codemode: integrate | discard"]
    panel --> decide["reconcile/decide.ts<br/>integrateRetained / discardRetained"]
    toolc --> decide
    decide --> pub["reconcile/publish.ts + git/merge.ts<br/>three-way merge, journaled publish"]
    publish --> parent["parent root worktree + index<br/>no commit"]
    decide --> child["lifecycle/child-removal.ts<br/>remove retained child"]
    child --> clean["cleanup/children.ts<br/>orphans/protection/cascade"]
```

| Component | Responsibility | Code |
|---|---|---|
| Gentle Shell adapter + interception | Detects `subagent_run`/`subagent_continue`, reads tool parameters, classifies roles, rewrites `workspace_root` to the prepared child and rewrites prompt mentions of the parent/primary worktree paths to that child (`task`, `prompt`, `context`), correlates native task ids, supports continuations. | `lib/adapter/gentle-shell.ts`, `lib/adapter/intercept.ts`, `lib/adapter/continuation.ts`, `lib/delegation-prompt.ts`, `lib/roles/classify.ts` |
| Role policy | Default `worker: isolated_write`; verify/explore/unknown remain `untouched`; non-isolation adapters refuse or downgrade per policy. | `lib/roles/policy.ts`, `lib/config.ts` |
| Delegation coordinator | Creates/reuses child worktree and root/child delegation rows, enforces writer lease and repository/parent locks, handles admission-rejection rollback, attaches native task ids, correlates completion, captures result, blocks conflicting continuations during decisions. | `lib/delegation.ts`, `lib/lifecycle/sub-workspace.ts`, `lib/lease-set.ts` |
| Child workspace lifecycle | Child layout `<parent>/.pi-worktrees/<project>/.workers/<id>` with layout/identity markers, root parent link, provisioning, safe continuation/resume checks, child removal. | `lib/lifecycle/sub-workspace.ts`, `lib/lifecycle/child-removal.ts`, `lib/naming/layout.ts` |
| Retained changeset + reconciliation | Captures worker base/result snapshots and delta; integrates it into parent worktree/index via index-free three-way merge with journal/recovery; reports conflicts/failures and keeps child+changeset when unresolved; never commits. | `lib/reconcile/retain.ts`, `integrate.ts`, `publish.ts`, `recover.ts`, `orchestrate.ts`, `lib/git/merge.ts`, `lib/git/changeset.ts` |
| Candidate decisions | `candidate_changes` (codemode-only) and `/workspace` panel expose `integrate`/`discard`; only an undecided pending/conflict/failed integration is decided, decision claims `integrating`, successful discard/integrate marks status and removes the child when safe, failures retain evidence. | `lib/tool-reconcile.ts`, `lib/reconcile/decide.ts`, `lib/tui/actions.ts`, `lib/tui/component.ts` |
| Cleanup protection | Child cleanup handles roots/verify/worker children, active delegations/orphans, lease protections, and live-session guards even in force mode; live child also protects its parent root from cleanup cascade. | `lib/cleanup/children.ts`, `lib/cleanup/workspaces.ts`, `lib/cleanup/execute.ts` |

## Candidate UX contract

- `/workspace` groups undecided integrations under their owning parent workspace inside a
  `Sessions (n) │ candidates (n)` tab strip (tabs switch with `Tab` only when both exist; only active
  list shown; active tab highlighted). Candidate label uses delegation `taskLabel` recorded from
  launch `label`/task prompt, falling back to child directory/id.
- `Enter` on a candidate opens its child worktree in `/files` directly (`openFilesAt`) for review; `/files`
  scope lists never show candidate children. `I` integrates and `X` discards after a short header
  confirmation summary.
- Panel actions do not require the current session to be bound to a root workspace; core/tool
  authorization still governs `candidate_changes`.
- Worker child worktrees are **not** registered with Gentle Shell's session-worktree registry
  (no `gentle-pi.session-worktree/v1` entry for candidate children), so unapproved candidate edits
  never surface in the shell's ordinary changes view; they are reviewed only through `/workspace`
  candidate rows and decided with `candidate_changes` or the panel `I`/`X` actions.
- Integrating never commits, never stages unrelated parent changes; on conflict/failure child and
  retained changeset stay for inspection.

## Depends on / used by

- Uses: Git runner/worktrees/merge/changeset, registry `delegations`/`integrations`/`snapshots`/`leases`,
  lifecycle create/sub-workspace/child-removal, provisioning, `lib/agent-status.ts`, `/files` direct
  open, `/workspace` candidates tab.
- Used by: `extensions/pi-workspaces.ts` hooks (`tool_call`, `tool_result`, `message_end`,
  `before_agent_start`), `candidate_changes` tool, cleanup engine, merge-cycle guards.

## See also

[Data](data.md) · [States](states.md) · [Flows](flows.md) · [Workspace panels](../workspace-panels/README.md) · [Workspace lifecycle](../workspace-lifecycle/README.md) · [Glossary](../../glossary.md)

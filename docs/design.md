---
title: Design — behavior, flows and states
owner: TBD
sources:
  - README.md
  - extensions/**
  - lib/**
verified: f060f31
status: current
---

# Design

This document explains how pi-workspaces behaves: the problem it solves, the features it offers, and
the flows and states that make those features safe. [architecture.md](architecture.md) maps the modules
and lists the invariants; [PRD.md](../PRD.md) is the specification. Read this one first.

## The problem

Concurrent agents sharing one working directory invalidate each other's reads, overwrite edits and make
the ownership of a change ambiguous. pi-workspaces does not orchestrate agents. Gentle Shell keeps
deciding what to delegate; this package owns **where** each agent runs, **what** it may touch and **how**
its result comes back.

## Principles

- **The primary checkout is never written.** Every write happens in a private Git worktree.
- **Retain, then decide.** A finished worker's changes are captured and kept; the parent chooses to
  integrate or discard them. Nothing is merged automatically and nothing is ever committed on the
  worker's behalf.
- **Fail closed.** An unknown identity, owner or state blocks the operation instead of guessing.
- **One writer per workspace**, enforced by a lease fenced with a monotonic generation.
- **One command.** `/workspace` is the only command; every workspace action is a key in its panel.

## Features

| Area | What you get |
|---|---|
| Protection | In the primary session, write-family tools and detected bash writes are blocked only inside the primary checkout when it has the principal branch checked out; worktrees are never blocked and delegated child sessions skip the guard. Nothing is created while you only browse |
| ODD write | Writing or editing `odd/tasks/<slug>.md` creates or reuses that ODD's workspace, named from the ODD at creation, and attaches that ODD worktree to the session while the session stays where it is; a prompt in the primary checkout creates nothing |
| Isolation | Each worker agent runs in its own worktree born from a snapshot of its parent (tracked changes, staged and unstaged content, eligible untracked files), provisioned with the allowlisted ignored files (`.env` / `.env.*` by default) and the dependency strategy (real `node_modules` directory of entry symlinks by default, with clone then private fallback). Root and ODD workspaces are provisioned from the primary checkout on creation. Verify and other non-writing agents are left untouched |
| Roles | Only `worker` is managed. `verify`, `explore`, review agents, judge agents and unknown agents are left exactly as the model wrote them — no delegation row, guard, rewrite, completion block or reconciliation |
| Retained results | A finished worker's delta is captured on a private ref and reported to the parent with its files and path |
| Reconciliation | `candidate_changes` (codemode-only; and the panel keys `I` and `X`) reviews, integrates or discards a retained result. Integration is a journaled three-way merge that never commits |
| Continuation | A retained worker can be continued in the same child worktree; its next completion supersedes the retained changeset |
| Lifecycle | Create, adopt, rename, relocate, suspend, resume, archive, restore and remove workspaces, each journaled |
| Cleanup | Previewed, scoped, and cascading to subagent worktrees and orphans; it refuses to remove anything holding unintegrated work |
| Sessions | Existing Pi sessions are discovered and imported without ever being overwritten or deleted; sessions that never started (header-only or notice-only) are never created or listed, activity is Pi's real entry timestamp, and a new conversation registers on its first user turn |
| Observability | A `/workspace-status` report and an opt-in, bounded, payload-free debug log |

## Module layers

One entry file and one `lib/`. The pure modules never import Pi; `tests/architecture.test.ts` enforces
that rule over the module directories.

```mermaid
flowchart TB
  Pi["Pi 1.10 extension host"] --> Entry["extensions/pi-workspaces.ts"]
  GS["Gentle Shell delegation tools"] -.->|intercepted| Entry

  subgraph Host["lib/ - host-facing files"]
    RT[runtime] --- BOOT[bootstrap] --- ROUT[routing]
    DEL[delegation] --- GUARD[guard] --- TOOL[tool-reconcile]
    CMD[commands] --- TUI[tui/] --- PROMPT[prompt-host]
  end

  subgraph Pure["lib/ - pure modules"]
    LC[lifecycle] --- SES[session] --- REC[reconcile]
    REG["registry (SQLite, journal, leases)"] --- GIT["git (snapshot, changeset, merge)"]
    ADP[adapter] --- ROLE[roles] --- PROV[provision]
    CLEAN[cleanup] --- NAME[naming] --- ODD[odd]
  end

  Entry --> Host
  Host --> Pure
```

## Starting in the primary checkout

A session that starts in the primary checkout stays unbound: prompts run there, nothing is created
and no switch happens, and the write guard refuses versioned writes (including detected bash writes)
only inside the primary checkout while it has the principal branch checked out, naming the next
step in one concise line while allowing writes whose targets are all gitignored, every write inside
any worktree, and every delegated child session. Writing an ODD
under `odd/tasks/` creates or reuses that ODD's workspace — named from the ODD at creation, with a
worktree and branch from its slug — and that ODD worktree joins the session while the session itself stays where it is. Manual
creation from `/workspace` requires a name. Nothing is named provisionally, and a workspace is
never renamed automatically afterwards.

A session that starts inside a managed worktree binds and leases it. A session that starts inside a
foreign worktree of the same clone is not moved: that worktree becomes the delegation parent.

## Delegation: how a launch is isolated

Every entry of a launch is decided before anything is created, so a refused launch leaves no worktree,
no delegation row and no lease behind.

```mermaid
flowchart TB
  L["delegation launch"] --> R{"agent role"}
  R -->|verify, explore, review, judge, unknown| U["left exactly as written"]
  R -->|worker| P{"resolve the parent"}
  P -->|workspace_root names the primary checkout| X1["refused"]
  P -->|path is not a worktree of this clone| X2["left to the upstream validation"]
  P -->|registered but archived, missing or gone from disk| X3["retired: refused"]
  P -->|live managed workspace| LS{"writer lease held by another live session?"}
  LS -->|yes| X4["refused, naming the owner"]
  LS -->|no| OK["prepare"]
  P -->|unmanaged worktree of this clone| OK
  OK --> ADOPT["register each distinct external parent once"]
  ADOPT --> CH["create the child worktree from a parent snapshot"]
  CH --> RW["rewrite the launch so its cwd is the child"]
```

Resolution is read-only. A parent is registered only after every refusal check has passed, so a blocked
launch never leaves a registry row behind. When a later registration fails after an earlier one
succeeded, the block says so instead of claiming nothing was created, because the registry cannot
unregister a workspace.

## A retained result and the parent's decision

```mermaid
sequenceDiagram
  participant W as Worker in the child worktree
  participant X as Extension
  participant P as Parent

  W-->>X: completion
  X->>X: capture the delta against the child's base snapshot
  X->>X: record it as pending and pin it on a private ref
  X-->>P: candidate changes id, child path and candidate_changes
  alt integrate
    P->>X: candidate_changes integrate
    X->>X: three-way merge into the parent, never a commit
    X->>X: remove the child worktree and its refs
  else discard
    P->>X: candidate_changes discard
    X->>X: remove the child worktree and the changeset
  end
```

An empty delta removes the child immediately and records nothing.

## Continuing a retained worker

A parent that finds a defect in a retained result can ask the same worker to fix it in the same child
worktree before integrating. Gentle Shell's `subagent_continue` has no working-directory field and
resumes the directory recorded for the task, so this package cannot steer the continued agent. What it
does is keep the retained work safe while that agent writes.

```mermaid
stateDiagram-v2
  [*] --> retained: first completion captured (pending)
  retained --> running: subagent_continue, once every other check passed
  running --> retained: next completion supersedes the changeset
  retained --> decided: integrate or discard
  running --> running: a replayed completion event is ignored
```

- **Continuing marks the delegation as running again**, only for a delegation whose result is retained
  (its integration is `pending`, `conflict` or `failed`). The mark is written last, after every
  blocking check of the call, so a blocked call changes no status. A delegation that was already
  integrated or discarded, and a task id this package does not know, are left untouched.
- **A retained child that is gone is refused.** If the child's record is archived or missing, or its
  path is no longer a directory, the continuation is blocked under `strict` and warned about
  otherwise. The decision uses the registry row read at that moment, never the one cached at start.
- **While it runs, nothing is merged or removed.** `integrate`, `discard` (and the panel keys `I` and
  `X`) refuse before touching anything, and cleanup refuses both the child and its parent.
  Reviewing the retained worktree keeps working.
- **A decision and a continuation are ordered by the parent workspace's lock.** A decision re-checks
  the delegation after taking the lock and claims the integration as `integrating`. The continuation
  marks `running` only while holding the same lock, and re-reads inside it that the retained child
  and its result are still there and still undecided. If the lock is held, or that re-read finds the
  result decided, gone or not verifiable, the continuation is refused and changes nothing. Continuing
  a delegation that is already `running` is accepted: re-marking it is idempotent. The lock is a
  cross-process file lock, held for the claim and for the merge or removal, not for the whole
  decision.
- **The next completion supersedes the previous one.** Captures of one delegation run one at a time,
  so overlapping completions leave exactly one `pending` integration and the earlier ones
  `discarded`. A completion event that was already handled is ignored and writes nothing, and a
  completion that arrives while an integration of the same delegation is `integrating` captures nothing.

Known limits:

- If the continued agent never reports a result (it was abandoned, or its session ended), the
  delegation stays `running` and the actions above keep refusing it. There is no command to release it:
  continue the same task again and let it finish, so that a terminal result is recorded. A
  cancellation on its own is not observed and does not release it.
- An integration marked `integrating` means a decision is running or was interrupted (for example by
  a crash). A continuation is refused while the mark is there. If it persists once no decision is
  running, review the retained result and the parent worktree, then run `candidate_changes` on that
  integration again. The retry settles the mark only when the retained data is still intact: it
  refuses with `child-changed` when the child worktree holds edits that were not captured.
- With `strict` off, a refused continuation is only reported and the call runs as the model wrote it,
  as for every other refusal of this package. Only `strict` blocks it.
- The same attempt delivered through both result channels carries no shared identity, so it is handled
  as two completions. This is harmless because the second one supersedes the first.
- Continuing a worker whose result was already integrated or discarded is not handled: its child
  worktree was removed, the planned recreation of a fresh one is not wired, and this package cannot
  tell Gentle Shell to resume anywhere else. What Gentle Shell does with the recorded directory in
  that case has not been verified.

## The `/workspace` panel

> **Historical panel design note:** this section described an earlier lifecycle-tab panel. Current
> behavior (the panel is titled `ODD Workspaces` — the command stays `/workspace` — and lists one
> row per ODD document of a worktree rather than one row per worktree; a row with zero attributed
> sessions is not listed, so deleting an ODD/worktree's last session removes its row while its
> registry record stays; single project/all-projects workspace list, `in progress`/`finished` tag summary
> and an `F` filter defaulting to `all` and cycling `all → in progress → finished` — a closed
> worktree carries no tag of its own; its detail shows the warning line `close worktree path
> removed (enter to restores)` below `path`, with restore on `enter` — `Sessions │
candidates` tabs, `Enter` opening `/files`, compact notices/confirms under the header, live-session guards,
> `/odd` and `/files` panels) is documented in
> [features/workspace-panels/README.md](features/workspace-panels/README.md). The historical
description below is kept for design context only.

One bordered overlay, drawn the way the other Gentle panels are and sized to its content. The
frame title carries the panel name (`ODD Workspaces` in the current panel; the historical
`Workspaces · pi-workspaces · odd-first` below), so no header line repeats it. Inside, a tab strip, a
workspace list on the left and the focused workspace on the right as aligned `label  value` facts,
then its conversations.

The list shows only the focus project's workspaces. The tabs are the lifecycle, not a filter you
cycle: Active is always there; Suspended, Archived (archived and missing) and External appear only
when they have something, and `←`/`→` move between them. Nothing of another tab is mixed into the
Active list. `A` shows every project of the registry instead, each as a bordered card headed by
the primary checkout's directory name; cards are always open, never collapsed. Inside a project,
rows for workspaces that own an ODD come first, labelled with the ODD title (falling back to the
ODD path's file stem) and showing the workspace name; then the project's other workspaces.
Delegated sub-workspaces are not rows: they are summarised under their parent row
(`N delegations`), because the panel selects sessions, not children. Each row's state glyph comes
from Gentle Shell's `agent-status` files, matched by the row's cwd realpath (`●` working, `◐`
blocked, `○` idle; a row with no status file, or one older than the 10 s heartbeat, is `○`),
never from color alone — the detail repeats the state as a word. `/` searches workspace labels and
ODD titles. On a row whose writer lease another session holds while reporting `idle`, `Enter`
offers takeover instead of opening: confirming takes the lease with a new, higher fencing
generation, so the displaced session keeps its conversation but can no longer write there and
learns it on its next renewal. A dead owner's lease is released instead, so generations stay low.
Nothing is deleted behind a live process's back. The selected row has a `selectedBg` band and a
`▸` marker. A thin rule separates the body from the key legend, which lists only the keys the
focus can use (the focused row's own keys first, then `N new · A all projects · / search ·
C cleanup`; key in the accent role, description muted). Every line is padded to the overlay width,
because Pi only repaints the cells a line covers. Keys are decoded with `matchesKey`, not the
host's namespaced keybinding ids. The panel opens on the Active tab.

`/workspace-status` is separate from the panel: it prints the read-only report of this session's
lease, pending integrations and unfinished journal operations, and `problems: none` when there is
nothing to act on.

## Cleanup cascade

```mermaid
flowchart LR
  C["/workspace, C"] --> PV["preview: children, orphans, size, role"]
  PV --> V{"unintegrated work, live lease or running delegation?"}
  V -->|yes| F["fail closed: neither the child nor its parent is removed"]
  V -->|no| E["remove children first, then the parent"]
  E --> RV["revalidate under locks before each removal"]
```

## Workspace lifecycle

```mermaid
stateDiagram-v2
  [*] --> intent
  intent --> active: created, named manually or from its ODD
  intent --> failed: creation failed
  active --> suspended: suspend
  suspended --> active: resume
  active --> archived: archive, recovery revision recorded
  archived --> active: restore from the recovery revision
  active --> missing: directory gone
  archived --> missing: directory gone
```

`archived` and `missing` are recovery states: a workspace in either is never a delegation parent and
never receives a conversation.

## Writer lease

One live writer per workspace. A lease carries a generation that grows on every acquisition (the
fence). A second live owner is refused; the current panel offers no takeover action, showing a
compact warning and hiding resume/close while another session is active. A dead owner's lease is
released through the lease API and an action carrying a stale generation is rejected. The write
guard blocks writes when the session does not hold its lease.

## Skill registry and hooks

A finished worker's skill reminders ride a registry at `~/.pi/skills/skills.json` (override
`PI_WORKSPACES_SKILLS_FILE`). The document is keyed by each skill's resolved `SKILL.md` path; an
entry carries `name`, `enabled`, `available`, `path`, and a `hooks` object with `enabled`, `prompt`
(phrases matched against the user's prompt), `pretool` and `posttool` (objects keyed by `bash`,
`read`, `write`, `edit`) with match strings. Every `before_agent_start` whose
`systemPromptOptions.skills` is an array (empty included) refreshes both scope documents: the host
loaded skills plus a disk scan of `<cwd>/.pi/skills`, `<cwd>/.agents/skills`, `<home>/.pi/skills`
and `<home>/.agents/skills`. A skill whose resolved path is inside the project roots is recorded in
`<cwd>/.pi/skills/skills.json` (created only when the project has entries); everything else,
including package skills, is recorded in the global file. `available` is automatic: `true` only
while Pi loads that exact path, `false` once it is no longer detected; entries are append-only and
never deleted. A same-name collision records both entries and only the path Pi loaded is available.
A missing global file is seeded once from a legacy `~/.agents/hooks.json` (read-only, never
deleted). Each skill's own `hooks/triggers.json` (parsed as data, never executed) only feeds its
entry and updates are additive: user-added hooks, manual values, unknown keys and disabled flags
survive; nothing is deleted or duplicated. Bytes that are not a valid JSON object are left
untouched and contribute no triggers or filtering; a malformed entry is skipped without breaking
its siblings. A project registry entry for the same skill path overrides `enabled`: the project value wins over the
global entry for that cwd in both context filtering and hooks, and a minimal project override holds
only `{ name, path, enabled }` without hiding the owning entry's availability or hooks.
`enabled: false` filters the skill out of `event.systemPromptOptions.skills` (gone
from the agent context, still loaded in Pi) and turns its hooks off; `hooks.enabled: false` keeps
the skill visible and turns only its hooks off; `available: false` disables its hooks
automatically. `pretool` refuses the matching call once with the reminder as the reason
(the tool's own block error), `posttool` steers a reminder after the tool and `prompt` matches the
user's prompt; prompt and posttool activations also send a visible TUI block titled
`Skill hook · <trigger> · <skill>` (whether a hook ever fires depends on the skill's configured
`prompt`/`posttool` rules — skills that only ship `pretool` rules never produce one); matching
settles a skill once per session and a successful `read` of its `SKILL.md` or `/skill:<name>`
settles it earlier. A toggle disables its skill for the next turn and prunes its trigger state so a
later re-enable re-indexes it. Delegated child sessions skip both the registry and the triggers.
Modules: `lib/skills/skill-triggers.ts`, `lib/skills/skill-registry.ts`, the `/skills` panel
(`lib/skills/skills-panel.ts`, `lib/skills/skills-command.ts`) and the wiring in
`extensions/pi-workspaces.ts`. The `/skills` command opens as a bottom section in Pi's input slot
(`ctx.ui.custom(factory)` with no options, framed with theme roles like `/image-generation`), lists
the available entries of both scope registries with their scope badge, opens a read-only detail
(path, effective status, hooks totals; `enter` there opens a separate scrollable hooks view
listing the configured rules) and toggles `g` (global `enabled`), `p` (project
override in `<cwd>/.pi/skills/skills.json`, winning for that cwd) or `h` (`hooks.enabled`); the
registries are refreshed from the last host-loaded skill list before opening and `available` is
never editable from the panel.

## Commit-size reminder

After a `bash` `git commit` succeeds, the extension measures the new `HEAD` commit with
`git show --numstat --format=` (added + deleted lines, lock files excluded). When the total exceeds
400 authored changed lines it sends one `pi-workspaces.commit-reminder` steer naming the limits
(recommended max 400, hard limit 800); it never blocks. It fires at most once per session and resets
only on `session_compact`. Modules: `lib/git/commit-size.ts` and the `tool_result`/`session_compact`
wiring in `extensions/pi-workspaces.ts`.

## Where the details live

| Question | Document |
|---|---|
| What are the modules and invariants? | [architecture.md](architecture.md) |
| What does the host provide and what is unverified? | [compatibility.md](compatibility.md) |
| Which configuration fields exist? | [configuration.md](configuration.md) |
| What is tested and what is not? | [testing.md](testing.md) |
| What is the full specification? | [PRD.md](../PRD.md) |

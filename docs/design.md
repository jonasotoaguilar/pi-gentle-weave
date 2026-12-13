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
| Protection | Write-family tools are blocked in the primary checkout, and nothing is created while you only browse |
| First prompt | The first prompt of a session started in the primary checkout is held, a provisional workspace is created and provisioned, the session is switched to it, and the prompt runs there exactly once |
| Isolation | Each worker and verify agent runs in its own worktree born from a snapshot of its parent (tracked changes, staged and unstaged content, eligible untracked files), provisioned with the allowlisted ignored files and the dependency strategy |
| Roles | Only `worker` and `verify` are managed. `explore`, review agents and unknown agents are left exactly as the model wrote them |
| Retained results | A finished worker's delta is captured on a private ref and reported to the parent with its files and path |
| Reconciliation | `workspace_reconcile` (and the panel keys `I` and `X`) inspect, integrate or discard a retained result. Integration is a journaled three-way merge that never commits |
| Continuation | A retained worker can be continued in the same child worktree; its next completion supersedes the retained changeset |
| Lifecycle | Create, adopt, rename, relocate, suspend, resume, archive, restore and remove workspaces, each journaled |
| Cleanup | Previewed, scoped, and cascading to subagent worktrees and orphans; it refuses to remove anything holding unintegrated work |
| Sessions | Existing Pi sessions are discovered and imported without ever being overwritten or deleted |
| Observability | A `V` diagnostic report and an opt-in, bounded, payload-free debug log |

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

## First prompt: from the primary checkout into a workspace

Pi lets an `input` handler hold the prompt, and an internal command can switch the session to a new
working directory. The routing uses both, so no launcher is needed.

```mermaid
sequenceDiagram
  participant U as User
  participant Pi
  participant X as Extension
  participant G as Git and registry

  U->>Pi: first prompt in the primary checkout
  Pi->>X: input event (session unbound)
  X-->>Pi: handled, prompt held
  X->>G: create the provisional workspace from a snapshot
  X->>G: provision it and take its writer lease
  X->>Pi: sendUserMessage("/workspace __route <nonce>")
  Pi->>X: internal command with switchSession
  X->>Pi: switchSession(file whose cwd is the workspace)
  Pi->>X: session_start, reason resume
  X->>Pi: deliver the held prompt, exactly once
  Note over X: a failure before delivery tells the user to resend.<br/>An ambiguous failure never replays the prompt.
```

A session that starts inside a managed worktree binds and leases it. A session that starts inside a
foreign worktree of the same clone is not moved: that worktree becomes the delegation parent.

## Delegation: how a launch is isolated

Every entry of a launch is decided before anything is created, so a refused launch leaves no worktree,
no delegation row and no lease behind.

```mermaid
flowchart TB
  L["delegation launch"] --> R{"agent role"}
  R -->|explore, review, unknown| U["left exactly as written"]
  R -->|worker or verify| P{"resolve the parent"}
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
  X-->>P: message with the files, the child path and the tool to decide
  alt integrate
    P->>X: workspace_reconcile integrate
    X->>X: three-way merge into the parent, never a commit
    X->>X: remove the child worktree and its refs
  else discard
    P->>X: workspace_reconcile discard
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
  `inspect` keeps working.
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
  running, inspect the retained result and the parent worktree, then run `workspace_reconcile` on that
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

One bordered overlay, drawn the way the other Gentle panels are: the frame title carries the panel
name and, muted, the filter and where the session is (`Workspaces · Provisional · workspace-a82f`),
so no header line repeats it. Inside, a workspace list on the left grouped by project (S11) and
the focused workspace on the right as aligned `label  value` facts, then its conversations. One
group row per project in the registry, headed by the primary checkout's directory name with its
workspace count: the current project comes first and starts expanded, the others start collapsed
as a single row that shows the highest state of its members (`● ◐ ○ ×`), so a working workspace
is never hidden. Inside a project, rows for workspaces that own an ODD come first, labelled with
the ODD title (falling back to the ODD path's file stem) and showing the workspace name; then the
project's other workspaces, `adopted` ones included. Delegated sub-workspaces are not rows: they
are summarised under their parent row (`N delegations`), because the panel selects sessions, not
children. Each row's state glyph comes from Gentle Shell's `agent-status` files, matched by the
row's cwd realpath (`●` working, `◐` blocked, `○` idle; a row with no status file, or one older
than the 10 s heartbeat, is `○`), never from color alone — the detail repeats the state as a word.
`/` searches workspace labels and ODD titles across groups and auto-expands the groups with a
match. On a row whose writer lease another session holds while reporting `idle`, `Enter` offers
takeover instead of opening: confirming releases a dead owner's lease through the registry lease
API, while a live owner is refused with the exact command a human must run — a live lease is
never taken silently. The selected row has a `selectedBg` band and a `▸` marker. A thin rule
separates the body from the key legend, which lists only the keys the focus can use — a group row
offers expand/collapse, not Enter-to-switch (key in the accent role, description muted), and the
state is not repeated in the footer. Every line is padded to the overlay width, because Pi only
repaints the cells a line covers. The body keeps one height while the selection moves. Keys are
decoded with `matchesKey`, not the host's namespaced keybinding ids. The panel opens on the
current workspace's own status filter.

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
  intent --> provisional: created and provisioned
  intent --> failed: creation failed
  provisional --> active: identified by name, branch or ODD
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
fence). A second live owner is refused, a takeover happens only after the previous owner is verified
dead, and an action carrying a stale generation is rejected. The write guard blocks writes when the
session does not hold its lease.

## Where the details live

| Question | Document |
|---|---|
| What are the modules and invariants? | [architecture.md](architecture.md) |
| What does the host provide and what is unverified? | [compatibility.md](compatibility.md) |
| Which configuration fields exist? | [configuration.md](configuration.md) |
| What is tested and what is not? | [testing.md](testing.md) |
| What is the full specification? | [PRD.md](../PRD.md) |

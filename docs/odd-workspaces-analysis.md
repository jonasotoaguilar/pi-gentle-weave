---
title: ODD-first workspaces — historical analysis
owner: TBD
sources:
  - docs/features/odd-worktrees/**
  - lib/odd/**
  - lib/lifecycle/odd-workspace.ts
verified: 8393983
status: current
---

# ODD-first workspaces: analysis

Status: historical design analysis — the feature has since been implemented and evolved. Current
behavior is documented in [features/odd-worktrees/README.md](features/odd-worktrees/README.md),
[features/isolated-delegation/README.md](features/isolated-delegation/README.md) and
[features/workspace-panels/README.md](features/workspace-panels/README.md). Inputs: the owner's idea,
`gentle-shell`, Pi 1.10 docs and this repository. Evidence is cited as `path:line`; `GS` is
`/home/jona/dev/upstream/gentle-shell`.

## 1. The idea

A workspace is an ODD (`odd/tasks/<feature>.md`). Writing a new ODD creates a worktree and branch named
after it and moves the conversation there. Editing an ODD that already has a worktree moves the
conversation to it. Temporary workspaces disappear; only delegations stay temporary, as sub-workspaces of
the parent's ODD. The plugin targets Gentle Shell only and requires `gentle-pi`. The panel lists ODDs with
the sessions that worked or are working on them (running or idle).

## 2. How Gentle Shell and Pi actually work (the constraints)

**Pi**
- A session's cwd is fixed in its file header. Only `switchSession` (or fork/new) changes it, and those
  exist only on the *command* context; Pi warns they "can deadlock if called from event handlers"
  (`extensions.md:1322`). Our route: record intent, then run a command with
  `sendUserMessage("/cmd",{expandPromptTemplates:true})` while **idle**; mid-turn that is rejected or sent
  as plain text (`extensions.md:1565,1644`). The documented deferral point is `agent_settled`
  (`extensions.md:665,1548`).
- `tool_call` handlers can **mutate `event.input`** (reaches the tool) and **block**; a block may carry
  `terminate:true`, and the loop stops early when every result in the batch terminates
  (`extensions.md:987`). A tool's `execute()` can also return `terminate:true` (`extensions.md:2320`).
  That is the clean way to end a turn; no `abort()` hack is needed.
- `write` is `{path, content}`, `edit` is `{path, edits:[{oldText,newText}]}`, `bash` is `{command}`.
  Relative paths resolve against the session cwd.
- What happens to a pending tool call when the session is replaced is **not documented**. Our route was
  only verified from an idle `input` handler (`odd/tasks/first-prompt-routing.md`, S8).
- `SessionManager.forkFrom(src, targetCwd, dir)` copies history into the target cwd's session dir
  (`session-manager.d.ts:404`). Our routed file already does this (`lib/session/routed-file.ts`).

**Gentle Shell**
- Per-session status is public: `<config home>/agent-status/<sha256(session id)>.json` with `state`
  (`working`, `blocked`, `idle`), `pid`, `cwd`, `task.title` (the first in-progress todo) and a heartbeat
  `updatedAt` refreshed at least every 10 s (`GS/docs/agent-status.md`). This is the running/idle source
  and it already carries the cwd, so a session maps to its workspace by cwd. A second source is the
  orchestrator presence heartbeat (15 s window, `GS/lib/orchestrator-presence.ts:233`) behind
  `orchestrator_list`.
- The session is confined to the project root plus **registered worktrees**. The tool
  `session_worktree_register` adds a same-clone worktree to the session (`GS/extensions/gentle-shell.ts:2683`);
  new sessions and forks do **not** inherit registrations (`GS/docs/gentle-shell.md:196`). Writing into a
  worktree outside the project root from a primary-cwd session therefore needs registration or hits the
  safety policy. Our own explorer subagent was blocked from reading `GS` for exactly this reason.
- Subagents are child processes (`GENTLE_PI_AGENTS_CHILD=1`) launched with `workspace_root`; only the
  parent session writes the feature document.
- The orchestrator's own workflow: large tasks create `odd/tasks/<feature>.md` before the first source
  write; **small tasks have no ODD and no feature document** (Task Size). A request may bundle several
  tasks, each assigned to the ODD it relates to .

**This plugin today**
- `bindOdd` has no production caller (`lib/session/bind.ts:41`); no ODD ever becomes a workspace.
- The guard is name-only and blocks the whole primary checkout for write tools; `bash` is not covered
  (`lib/guard.ts:22-82`).
- A child delegation has `parentWorkspaceId` but no ODD ref (`lib/lifecycle/create.ts:245`).
- No code carries uncommitted work; `captureSnapshot` turns it into a commit.

## 3. Mechanisms compared

| | Moment | ODD file | Session switch | Main stays clean | Main weakness |
|---|---|---|---|---|---|
| A. Redirect before the tool | `tool_call` | Plugin creates the worktree, rewrites `input.path` to it | `agent_settled` | Yes | Outside-root policy; relies on `event.input` mutation (documented, unspiked); `edit` `oldText` must match the worktree copy |
| B. Write, then carry (the owner's second idea) | `tool_result` | Lands in main (the one allowed path), then copied to the worktree and removed from main | `agent_settled` | After the move | Main is dirty in between; a crash leaves the file there (recoverable by a baseline scan) |
| C. Model-driven (a tool the model calls) | Model calls `workspace_open(odd)` before writing | Written in the worktree after the move | Tool returns `terminate:true`, switch at `agent_settled` | Yes | Needs model compliance; the guard is the backstop and tells the model what to call |
| D. Block and write it ourselves | `tool_call` | Plugin writes `input.content` into the worktree, blocks the call with `terminate:true` and a reason | `agent_settled` | Yes | Only for `write`; the model never sees its own tool succeed |

Recommendation: **A with B as the fallback**, and C's tool as an explicit entry point. A gives the most
direct result and needs no data movement; B covers what cannot be redirected (bash, Python, `apply_patch`).
`terminate:true` on a guard block ends the turn cleanly when the model tries to keep writing in the primary
checkout while a move is pending.

## 4. Scenarios

Legend: **OK** means the design handles it; **Decision** means the owner must choose; **Spike** means it
depends on something to verify against real Pi.

### A. How a session starts
1. Fresh in the primary checkout, only questions and reads: nothing is created. **OK.**
2. Fresh, user asks to continue ODD X that has a worktree. The model reads the ODD (main copy or
   worktree) and edits it. Reads never move; the first write or edit of X moves to X's worktree. **OK.**
3. Resuming an old pre-plugin session from the primary checkout: history exists, no association. It moves
   on its first ODD write; its history is carried by the fork. **OK.**
4. Resuming a managed session (cwd inside a worktree): bind by cwd and association. **OK.** Worktree
   missing, archived or merged: recovery row in the panel, writes blocked, no silent recreation. **OK.**
5. The user starts Pi inside a worktree by hand: bind by cwd; if it is a managed worktree take its lease,
   otherwise treat as an unmanaged checkout. **OK.**
6. `/new` inside a worktree keeps its cwd (Pi `newSession`), so the new conversation is associated with
   the same workspace by cwd. **OK.**
7. `/fork` and `/tree` navigation: new session file, same cwd; re-associate, do not re-move. `/reload` is
   `session_start` with reason `reload`: rebind only. **OK**, needs a test per reason.

### B. The ODD itself
8. New ODD written with `write` from the primary checkout: Mechanism A. **OK, Spike.**
9. ODD created with `bash` heredoc or Python: cannot redirect. Fallback B: baseline scan at
   `agent_settled`, adopt a new `odd/tasks/*.md`, carry that file only. **OK.**
10. ODD already tracked on the default branch, the model edits the **main copy** while a worktree exists:
    redirect the edit to the worktree copy. `oldText` may not match if the copies diverged; then the edit
    fails like any failed edit and the model re-reads. **OK.**
11. The model edits the worktree copy by absolute path from a primary-cwd session (the owner's resume
    case): nothing to carry; the edit lands correctly, the session moves at `agent_settled`. Detect by
    resolving the path against registered worktree roots. **OK.**
12. Slug collision with an archived or merged ODD: the key is a stable workspace id plus the ODD path, not
    the slug alone; an archived owner offers restore, never reuses silently (PRD 4.3). **Decision.**
13. ODD renamed or deleted mid-work: identity must not change with the slug; the path is an alias list
    (`ownsOdd` already covers aliases, `lib/session/bind.ts:139`). **OK.**
14. A request bundles several ODDs: the session binds to the first. Others are worked by delegation to
    sibling workspaces (`workspace_root`), the way Gentle Shell delegates parallel work. **OK.**
15. Slug rules: unsafe characters, very long names, non-ASCII, case-insensitive filesystems. Reuse
    `slugify`; cap length; branch name derived the same way. **OK.**

### C. Work that has no ODD
16. Small tasks never have an ODD in the Gentle Shell workflow. Blocking all non-ODD writes in the primary
    checkout would fight the orchestrator's own small path. **Decision**, see section 6.
17. Edits to other repositories or paths outside the project (`~/.config/...`): out of scope, never
    touched. **OK.**
18. Writes by `bash`/Python that are not an ODD: only visible by effect. Baseline scan reports them and
    keeps the primary guard on; no automatic carry. **OK**, carry later if a real case appears.

### D. Several sessions
19. Two sessions create the same new ODD: creation is serialized by the repo lock; the loser sees an owner
    and takes the "existing ODD" path. **OK.**
20. Session B wants ODD X while session A holds its writer lease. If A's status is `working`: block with a
    reason before the write. If `idle`: offer to take over only after the user confirms. **Decision.**
21. A crashed session still holds a lease: pid and start marker prove it dead; the lease is replaced. **OK**
    (exists). Linux-only pid marker; Gentle Shell also runs on Windows. **Decision**, see section 6.
22. The same session id resumed in two terminals: the lease refuses the second. **OK.**

### E. Delegation
23. A subagent worker writes in a child worktree of the ODD workspace. The child records the parent's ODD
    ref, and ODD ownership treats "child of the owner" as legitimate instead of `offer-switch`. **OK.**
24. A subagent edits the ODD itself: children do not own the feature document; block with a reason.
    **Decision.**
25. A delegation whose parent is still in the primary checkout (no ODD yet): refused today (child needs a
    parent workspace); the message should tell the model to write the ODD first. **OK.**

### F. Git
26. The primary checkout is on a feature branch, detached, or dirty: the base is the configured ref (default
    branch), never the current branch silently. The user's own uncommitted edits stay where they are; only
    the session's ODD file is carried. **OK.**
27. Branch or path already exists: refuse and report, never `--force`. **OK** (exists).
28. Submodules, LFS, bare repos: fail closed with a clear message. **OK** (exists).
29. The ODD merged and the worktree removed after the PR: the workspace becomes `archived`; the ODD row
    stays in the panel with its history. **OK.**
30. `node_modules`/env provisioning for the new worktree: existing provisioning. **OK.**

### G. Gentle Shell
31. `gentle-pi` missing or loaded later (load order): probe at `session_start` and again at
    `before_agent_start`; warn once; stay read-only for ODD moves until present. **OK.**
32. Registering the worktree with the session so the outside-root policy does not block writes: the
    registry exists, but only a tool exposes it. **Spike**: how an extension registers it (call the tool,
    or an exported API).
33. Compaction drops conversation text: the binding must come from the registry and the session header,
    never from a message. The "moved" notice is a custom message entry, not a summary-dependent fact.
    **OK.**
34. Panel session state: read `agent-status/*.json`, keep fresh ones (`updatedAt` within ~30 s and pid
    alive), group by `cwd` against workspace paths. **OK**, `Spike` for the config-home path.

### H. Failures in the move itself
35. Worktree created, switch cancelled by `session_before_switch`: keep the worktree, tell the user, retry
    on the next settle. **OK.**
36. Switch fails after the ODD was written to the worktree: nothing lost; the file is in the worktree.
37. Crash between "worktree created" and "association recorded": the intent journal exists
    (`registry.journal`); reconcile completes or compensates. **OK**, needs a test.
38. The pending move is plain data (workspace id, session file) because `withSession` runs after the old
    session shut down. **OK.**

### I. Worktrees the agent creates itself
The model has no worktree tool: this plugin creates worktrees automatically and must not tell the model to
call one. A model can still run `git worktree add` through `bash` (habit, or a request that names a worktree).
39. **One worktree created before anything is written.** Detect by effect: after every `bash` result,
    compare `git worktree list --porcelain` with the known set. A new
    entry is **adopted in place**: registered in our registry (provenance `adopted`, no ODD yet) and in
    Gentle Shell's session registry. It is never renamed or moved: the model already holds that path, and
    `git worktree move` would break its next command. The next tool result gets one appended line saying
    so (we already patch results, `extensions/pi-workspaces.ts:166`). The session does not move yet.
40. **The first write into an adopted worktree decides the home.** A write by absolute path into it from a
    primary-cwd session starts a pending move to that worktree; an ODD written there gives it its
    identity. So "the agent made the worktree first" and "we made it" converge on the same flow.
41. **Several worktrees before the first write.** All are adopted. The home is the first one written into.
    The others stay adopted-without-ODD and are normally worked by subagents (`workspace_root`), which is
    how Gentle Shell structures parallel work; a session still has one home.
42. **The agent creates one with `workspace_root` delegation in mind.** The delegation interceptor already
    registers an explicit `workspace_root` as a workspace; that stays, now as a sibling ODD workspace, not a
    child, when it names an existing ODD worktree.
43. **Name collision with a worktree it just created** (same slug, different path): refuse ours, adopt the
    existing one. **OK.**
44. **A worktree made by hand outside any session** (not by an agent): stays an external row, adopted only
    on request (exists today).
45. **The model needs to know how this works.** There is no worktree tool, so the prompt section is ours (`lib/prompt-host.ts`): worktrees are automatic, write the
    ODD first, the session moves by itself, do not create worktrees by hand, delegate parallel work with
    `workspace_root`. **OK**, see task I12.

### J. A session that already has a home
46. **In worktree A the agent creates worktree B for different work.** Adopt B (scenario 39). The session
    stays in A: its cwd cannot change without a fork, and nothing in B has an ODD yet. B becomes the home
    only through rule 2 below.
47. **In worktree A, after finishing, a different request makes the agent write a NEW ODD.** The new ODD is
    created in a new worktree and the session is forked into it. The fork copies the history; the original
    session stays associated with A and can be resumed there. **Base: the configured base ref (the default
    branch), never A's branch.** An ODD ships as its own PR. Basing on A is the exception, and today
    nothing can say "this depends on A"; the move message states the base and how to base on another ref.
48. **In worktree A the agent edits an ODD that belongs to C.** No move: the session already has a home.
    Associate the ODD (`associatedOdds`, as `bindOdd` does) and take C's writer lease only if it writes
    there. **Decision.**
49. **In A the agent edits a finished ODD that has no worktree** (a stale status line). Associate, do not
    spawn a worktree: only an ODD **created** (new file) or an ODD edited from the primary checkout creates
    one. **OK.**
50. **Two new ODDs created in one turn.** The first creates the home; the second is adopted as a sibling and
    reported. The next created ODD in a later turn forks again. **OK.**
51. **A leaves its cwd**: the ODD is merged and the worktree removed by the agent while the session is
    in it (`git worktree remove`). The cwd vanishes under Pi. Reconcile marks the workspace `missing`; the
    next `session_start` warns and the panel offers recovery. **OK, needs a test.**

### K. Home transitions (the rule table)

| Event | Session in | Action |
|---|---|---|
| ODD **created** | primary | create workspace from the base ref, redirect the write, fork into it |
| ODD **created** | worktree A (other ODD) | same, from the base ref; A and its session stay |
| ODD **edited**, owned by W | primary | redirect to W, fork into W (resume) |
| ODD **edited**, owned by C | worktree A | associate; lease C only when writing there; no move |
| ODD **edited**, no owner | worktree A | associate only |
| Write by absolute path into an adopted/owned worktree | primary | pending move to it |
| `git worktree add` result | any | adopt in place, notify, no move |
| Write without an ODD | primary | block, tell the model to write the ODD first |
| Write without an ODD | worktree (home) | allowed: it is that ODD's work |
| Any tool call while a move is pending | primary | block with `terminate:true` |

A session has one **home** (its cwd and writer lease). Other workspaces it touches are **adopted** or
**associated**: Gentle Shell already supports several registered worktrees per session, so the registry
side exists; our writer lease today is a single slot (`state.lease`) and has to become a set.

## 5. Proposed design

**Unit.** One workspace per ODD. Identity is a stable id; the ODD path (with aliases), slug, branch and
display name hang off it. A delegation child is a sub-workspace: `parentWorkspaceId` plus the parent's ODD
ref.

**Guard in the primary checkout.** The only path writable there is `odd/tasks/<slug>.md`, and it is handled
by the move. Other writes follow the decision in section 6.

**Move (A, with B as fallback).**
1. `tool_call` of `write`/`edit` on an ODD path from any cwd: resolve the owner (existing workspace by ODD
   key or alias) or create the worktree and branch under the repo lock. Register the worktree with the
   session (spike 3). Rewrite `event.input.path` to the absolute worktree path. Record a pending move as
   plain data.
2. While a move is pending, any other mutation in the primary checkout is blocked with `terminate:true` and
   a reason that says what is happening.
3. At `agent_settled`, run the move command: fork the session with its history into the worktree,
   `switchSession`, and in `withSession` send one message for the user and the model.
4. Fallback: at `agent_settled`, compare the primary checkout with the baseline taken at session start. A
   new or changed `odd/tasks/*.md` is adopted the same way, carrying that file only.

**The message.** One visible message, delivered as a custom message (`pi.sendMessage`, `display:true`) plus
`ui.notify`: the ODD, worktree and branch, "the primary checkout is clean", a warning that earlier absolute
paths are stale, and an instruction to continue. `sendMessage` is declared in `lib/api.ts` but unused in
production, so prototype it.

**Identity.** Name and branch come from the ODD slug at creation. No provisional name, no rename. The path
never moves: that would break the live cwd and force another fork. A changed ODD title only changes the
display name.

**Panel.** Rows are ODDs: state glyph, title, progress `done/total`, branch. The detail lists its sessions
with `running`, `idle` or `blocked` (from `agent-status`), its delegation children nested, and the lease
holder. `Enter` opens the ODD (latest idle conversation, or a new one). There is no provisional list.

**Requirements.** `gentle-pi` is required: probe tools at `session_start` and `before_agent_start`, warn
once, degrade to read-only for moves. The plugin stops claiming other hosts.

## 6. Decisions for the owner

1. **Small tasks without an ODD.** Options: (a) allow edits in the primary checkout when no ODD exists
   (matches the orchestrator's small path; isolation only for ODD work), (b) block and ask the model to
   write a minimal ODD first, (c) a switch (`unscoped: allow|block`) with (a) as the default. Recommended: (c).
2. **Second session on a leased ODD.** Block while the holder is `working`; offer takeover only
   (implemented: the takeover fences the holder with a higher generation). when it is
   `idle` and the user confirms. Or always block. Recommended: the first.
3. **Redirect before the tool (A) or write then carry (B) as the primary mechanism.** Recommended: A with B
   as fallback, after the spikes.
4. **`N` in the panel.** New ODD: asks for a title, creates worktree, branch and a document skeleton from
   the feature-document format. Or remove `N` and let the agent create ODDs. Recommended: keep it.
6. **New ODD while in a worktree.** Decided: fork from the base ref (default branch), keeping A with its session.
5. **Windows.** Gentle Shell supports it; the pid-reuse marker here is Linux-only. Keep Linux-only for now
   and say so, or take `updatedAt` freshness from `agent-status` as the liveness proof on every platform.

## 7. Spikes (done, results in `odd/tasks/odd-workspaces.md` L5-L7)

1. A `write` whose `event.input.path` is rewritten in a `tool_call` handler lands in the new path, and
   an `edit` behaves the same.
2. A guard block with `terminate:true` ends the turn; the move dispatched at `agent_settled` switches the
   session and delivers the continue message exactly once in the interactive TUI.
3. How an extension registers a worktree with the session (`session_worktree_register` internals) so
   writes outside the project root are allowed.
4. `pi.sendMessage` with `customType` and `display:true` renders for the user and reaches the model.
5. The config-home path for `agent-status` and that an extension can read it.

### Spike results that change the design
- Rewriting `event.input.path` works for `write` and `edit` on a real Pi process; the model sees the
  rewritten absolute path in the result. `edit` matches `oldText` against the rewritten file.
- `terminate:true` ends the turn **only when every result in the batch terminates**. If a sibling call
  succeeded, the model gets one more request and sees the block reason. While a move is pending, block
  **every** tool call (reads too) with `terminate:true`, not only writes.
- The move dispatched at `agent_settled` runs exactly once, `switchSession` works and `withSession` runs
  once; the next tool call runs in the new cwd. Verified in RPC mode only; print mode cannot host it.
- `sendMessage` custom messages persist (`custom_message`, `display:true`) but reach the model as plain
  `user` messages (type stripped). `triggerTurn:true` starts a turn when idle and the call does not return
  until that turn settles: never `await` it inside `withSession`; use `triggerTurn:false` plus the
  continue prompt, or fire it without awaiting.
- Not verified: TUI rendering of `display:true`; a switch into a file written by `forkFrom`; behavior with
  a slow real model.

## 8. Decisions taken

- Writes in the primary checkout without an ODD are blocked until an ODD exists.
- A second session on a leased ODD is blocked while the holder is `working` and offered takeover when `idle`.
- The ODD write is redirected before the tool runs; carrying the ODD file is the fallback.
- A new ODD created from a worktree is based on the default branch; the original session stays with its ODD.
- An ODD owned by another workspace and edited from the current home is associated, not moved to; the
  other workspace's lease is taken only when the session writes there.
- Whenever a worktree is created, adopted or associated for a session, it is registered with Gentle Shell
  (the effect of `session_worktree_register`) and the agent is told in the tool result.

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

## Toggling versioning with `/odd-tracked`

`/odd-tracked` flips a repository between the two layouts above through
local Git state only. Its panel (input slot, framed like `/skills`) reports
`versioning: on`, `versioning: off (disabled for this repository)`, or
`versioning: never (ignored by gitignore)` when a project `.gitignore` or a
global excludes file ignores `odd/` — that policy wins over the switch, is
named in the panel, and is never edited. **Disable** appends the shared
layout's marked `/odd/` rule (`# pi-workspaces: shared odd`) once to the
common `info/exclude` (resolved via `git rev-parse --git-path info/exclude`,
so linked worktrees agree) and untracks tracked `odd/` files from the current
index, leaving them on disk. **Enable** removes only that marked rule and
stages regular files under `odd/` (symlink files and directories are skipped,
never staged); if a shared `odd/tasks` symlink exists in the current or a
linked worktree and no policy hides it, Enable refuses and leaves the local
rule intact so the link stays hidden. `/odd-tracked on|off` applies the same
engine without the panel. Implementation: `lib/odd-tracked.ts`,
`lib/odd-tracked-panel.ts`, marked-rule primitives in
`lib/git/local-exclude.ts`, registration in `lib/commands.ts`.

## The two `odd/` layouts

Worktree creation detects the layout from the tracked tree at the base revision
(`git ls-tree <base> -- odd`), independent of which ignore source (project `.gitignore`, a
global/user excludes file, or `info/exclude`) marks `odd/` ignored. When `odd/` is
versioned, creation behaves as before: each worktree gets its own real `odd/` from Git
and nothing is linked or excluded. When `odd/` is unversioned, the primary checkout's
`odd/tasks` is ensured first (created recursively, so the link target is never dangling),
the worktree gets a real `odd/` directory containing only an `odd/tasks` symlink to the
absolute primary `odd/tasks` (a whole-`odd` symlink would not be ignored by `odd/` and
`git add -A` would stage it). Only when Git does not already ignore `odd/`
(`git check-ignore -q -- odd` in the new worktree, after the link exists) is `/odd/`
appended once — marker `# pi-workspaces: shared odd` — to the repository common-dir
`info/exclude`, so the shared directory stays invisible to `git status`/`add`/`commit`
even when no ignore source exists; when a project `.gitignore`, a global/user excludes
file, or an existing exclude rule already ignores `odd/`, no exclude file is touched
and no tracked `.gitignore` is ever edited. After the link and any local rule exist, the
worktree is rechecked against Git's real ignore result (including negations such as
`!/odd/`): if project policy overrides the local rule and would leave `odd/` visible,
creation fails closed, rolls back the link/dir and any exclude append, and never leaves a
stageable symlink. All worktrees then see and write the same
ODD documents. Creation is idempotent and fail-closed: an existing foreign symlink or
real `odd/tasks` directory is never deleted or overwritten. Implementation:
`lib/lifecycle/odd-shared.ts`, wired into `createOrReuseOddWorkspace` and
`createRootWorkspace`.

Writes through a shared `odd/tasks` symlink are located **logically** inside the
worktree they were addressed through, before any realpath resolution
(`lib/odd-route.ts`, `lib/bash-writes.ts`): a write from a second worktree enters or
associates with that worktree under the usual single-owner rules instead of being
misattributed through the symlink target to the primary checkout or the ODD's owner.
The registry keeps recording where each ODD was born — workspace `branch`,
`primaryOdd`/`associatedOdds`/`activeOdd`, the create journal payload (branch and ODD
path, kept on completion), and `findOddOwner` — and panel helpers read the shared
documents through the link (with the primary-checkout fallback for closed worktrees).
Restore, reopen/reconcile (including finishing an interrupted creation and repairing
present workspaces), and relocation re-assert the shared layout idempotently from the
workspace's recorded base revision; removal and cleanup delete only the symlink entry
and never the primary documents, and workstate loss reporting does not report shared
ODD documents as unbacked.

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
    reg --> tags["odd/tags.ts + odd/completion.ts<br/>in progress/finished/unfinished"]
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
| Provisioning | Applies default dotenv allowlist and dependency directory handling (`nodeModules: "symlink"` as a real directory of per-entry symlinks, fallback clone then private) to new root/ODD/worker worktrees. Defaults are defined in `lib/provision/allowlist.ts` and `lib/provision/dependency-dirs.ts`. After creating each dependency dir/symlink, Git safety asks `git check-ignore` in the worktree: already-ignored paths touch no exclude file, otherwise one marked anchored rule is appended to the common `info/exclude` (never the tracked `.gitignore`), so provisioned symlinks never appear in `git status`/`git add -A`/commits; if verification fails, paths created by that provisioning call are rolled back and any `info/exclude` change from the call is restored to its arbitrary pre-call bytes, including non-UTF-8 content, while newly appended rules are written as UTF-8 (negation overrides such as `!/deps/` fail closed). | `lib/provision/*`, `lib/config.ts` |
| ODD parser and tags | Parses title, specs, logs, current bullet tasks and legacy task tables; a task is done by commit-SHA evidence (legacy Status `done` compatibility documented in `data.md`); closing a task means replacing the Commit cell with the real delivered commit SHA (or an explicit terminal Status word): `inline` is only a Route value and placeholders such as `this branch` or `docs commit of this PR` stay pending until replaced; a readable document with no recognizable tasks (no Tasks section, an empty Tasks section, or no task rows) counts as zero tasks (`0/0`, finished) and a merged such worktree auto-closes like any finished ODD, while an unreadable/absent ODD stays `unknown` and is never fabricated as finished; `workspaceTags` derives the core finished/close states; the panel renders tags `in progress`/`finished`/`unfinished` (primary checkout always in progress; a finished ODD returns to in progress when a new task is added; a closed worktree with pending tasks is `unfinished` in the error color while closed+finished stays `finished`; a closed worktree's detail shows an aligned `close` fact row whose warning-role value is `worktree path removed (enter to restores)`, and no redundant finished sentence). | `lib/odd/parse.ts`, `lib/odd/paths.ts`, `lib/odd/tags.ts`, `lib/odd/completion.ts` |
| Session routing | Associates conversations with workspace/ODD, creates routed session files with cwd in the workspace, moves/restores sessions at safe boundaries, refuses silent wrong-workspace resume. | `lib/session/route.ts`, `lib/session/bind.ts`, `lib/session/move.ts`, `lib/session/restore.ts`, `lib/routing.ts` |
| Auto-retirement | Merge cycle scans every registered project (forced async on session start and after merge-like bash commands; non-forced calls reuse a 5-minute per-project window), fetches/prunes, fast-forwards a clean primary on its principal branch, and auto-closes merged finished root workspaces: all ODD tasks carry commit SHAs, and the branch commits, ODD-listed commit hashes or worktree tree match the freshest principal ref (local principal when safely fast-forwarded, otherwise `origin/<principal>`), passing every guard (no live session/lease, active children, dirty tree, unbacked ignored files, undecided integrations, pending move/reconciliation). Closed worktrees carry no close tag; their detail shows an aligned `close` fact row with warning-role value `worktree path removed (enter to restores)`. | `lib/merge-cycle.ts` |
| Panel surfaces | `/workspace` shows ODD path, task progress, tags and `o` opens `/odd`; `/odd` lists documents across every real worktree (never `prunable`/`locked` entries or ephemeral `.workers/<id>`/`.children/<id>` worker worktrees) with origin labels, fixed header stats, task status markers and term search; a document whose file vanished after listing is read from its branch/HEAD Git object without switching branches, or dropped on reload when no blob exists — never a raw `ENOENT` path. | `lib/tui/loader.ts`, `lib/tui/odd.ts`, `lib/tui/view.ts`, `extensions/odd.ts`, `lib/odd-panel/*` |

## Depends on / used by

- Uses: Git CLI runner, registry tables (`repositories`, `workspaces`, `sessions`,
  `session_workspaces`, `journal`), naming/layout modules, provisioning, lifecycle removal/restore,
  agent-status and leases for auto-close guards.
- Used by: `extensions/pi-workspaces.ts` hooks, `/workspace` panel actions (`o`, restore, close),
  `/odd` reader, cleanup and merge-cycle.

## See also

[Data](data.md) · [States](states.md) · [Flows](flows.md) · [Workspace panels](../workspace-panels/README.md) · [Glossary](../../glossary.md)

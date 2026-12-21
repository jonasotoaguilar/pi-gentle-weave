---
title: Workspace panels — README
owner: TBD
sources:
  - extensions/files.ts
  - extensions/odd.ts
  - lib/tui/**
  - lib/files/**
  - lib/odd-panel/**
  - lib/manager.ts
  - lib/commands.ts
  - lib/agent-status.ts
  - README.md
verified: f060f31
status: current
---

# Workspace panels

Three complementary Pi TUI surfaces expose workspace state without writing files themselves:
`/workspace` (`alt+e`) manages worktrees, conversations, candidates and lifecycle actions; `/files`
(`alt+p`) inspects changes and inserts paths/comments; `/odd` (`alt+o`) reads ODD documents across
worktrees.

## Screens

`/workspace` — the manager over the project's worktrees and candidates, with scope `all projects`, the
status tags (`in progress`, `finished`, `unfinished`) and the counts under `all`.

![The /workspace panel: ODD workspaces grouped by project, tags for in progress, finished and unfinished, ages on the right and the key legend at the bottom](../../../assets/screenshots/workspace-panel.png)

`/odd` — the ODD reader across every worktree: fixed header facts (`tasks 5/6 · specs 6 · log 5 ·
workspace: main`), done/pending task markers, styled Markdown on the right and AND search.

![The /odd panel reading odd/tasks/content-quality-refinements.md: the task list on the left, the header facts, specs, tasks and log on the right](../../../assets/screenshots/odd-panel.jpg)

`/files` — review the changes without leaving the terminal: every changed file with its status and
added-line marks, a line-focused preview, and `c` writing a comment on a marked line (here
"pon el logo a la izquierda" on the README header).

![The /files panel: changed files on the left, the selected README diff on the right with a line comment attached to the added header](../../../assets/screenshots/files-panel.png)

## Components (C4 level 3)

```mermaid
flowchart TB
    subgraph ws["/workspace manager"]
        cmd["commands.ts + manager.ts<br/>overlay seam"]
        loader["tui/loader.ts<br/>registry + git + agent-status"]
        comp["tui/component.ts<br/>keys, dialogs, outcomes"]
        view["tui/view.ts<br/>pure render"]
        act["tui/actions.ts<br/>actions"]
        oddread["tui/odd.ts<br/>ODD/session rows"]
        cmd --> loader
        loader --> comp --> view
        comp --> act
        act --> cmd
        loader --> oddread
    end
    subgraph fl["/files picker"]
        fcmd["extensions/files.ts<br/>command + alt+p + internal openFilesAt"]
        fscope["files-scope-view.ts + files-scope-detail.ts"]
        fpick["files-picker-view.ts<br/>orders/preview/notes"]
        fcmd --> fscope --> fpick
    end
    subgraph od["/odd reader"]
        ocmd["extensions/odd.ts<br/>command + alt+o"]
        ogrp["odd-group.ts + odd-listing.ts"]
        oview["odd-view.ts + odd-markdown.ts"]
        ocmd --> ogrp --> oview
    end
    comp -->|"outcome: files path"| fcmd
    comp -->|"outcome: odd path"| ocmd
    comp -->|"resume/new/delete/close/cleanup/lease"| core["lifecycle, session, cleanup, registry"]
    fpick -->|"insert paths/notes"| host["Pi editor sink"]
    oview -->|"external open"| ext["$EDITOR/$VISUAL"]
```

| Component | Responsibility | Code |
|---|---|---|
| `/workspace` overlay seam | Opens the two-pane custom TUI, loads data once (and all projects on `A`), converts outcomes (switch, odd, files, closed) into command actions. | `lib/commands.ts:runWorkspace`, `lib/manager.ts:createWorkspaceManager` |
| Workspace loader | Builds project/workspace/session rows, live agent state (`agent-status` by cwd realpath), tag counts, candidates from undecided integrations, leases/open state, ODD metadata. | `lib/tui/loader.ts`, `lib/tui/odd.ts`, `lib/agent-status.ts` |
| Workspace renderer | Pure layout: header line for scope counts/status, a reserved one-line row under it for a single notice/confirm/busy message (blank when idle); left workspace rail with project cards, tags, filter and fuzzy search; right detail with facts, `Sessions (n) │ candidates (n)` tabs, max-height list with scroll hints; footer keys only. | `lib/tui/view.ts` |
| Workspace keys/actions | Arrow/Tab pane and tab focus, Enter worktree/candidate `/files` open, restore confirm, sessions resume/delete, integrate/discard confirmations, close/cleanup flows, Esc cancel, notice lifecycle. | `lib/tui/component.ts`, `lib/tui/actions.ts`, `lib/tui/types.ts` |
| `/files` scope + picker | Scope chooser lists `main` plus the session's root worktrees and registered root worktrees; `a` widens to all root worktrees while worker-child candidates are always hidden. Picker browses/previews files, uses fzf-style term orders, annotates ranges/whole files, inserts via Pi `pasteToEditor` or opens `$EDITOR`; space in a query is an AND separator. Internal `openFilesAt` opens a candidate child directly without adding it to scope lists. | `extensions/files.ts`, `lib/files/files-scope-view.ts`, `lib/files/files-picker-view.ts`, `lib/files/files-orders.ts`, `lib/shared/open-external.ts` |
| `/odd` reader | Lists every real worktree's ODD (most recent first, `s` alphabetical; `prunable` entries and ephemeral `.workers/<id>`/`.children/<id>` worker worktrees excluded in every scope), search terms split on spaces (AND), fixed header for focused ODD (`tasks done/total · specs · log`), ✓/○ TUI task-row markers with success/warning roles, origin workspace label from registry when known, `/odd`/`alt+o` same command path. A document whose file vanished after listing is read from its checkout's branch/HEAD Git object (`git show <ref>:odd/tasks/<name>.md`, no checkout/branch switch); with no blob it drops on reload with a neutral gone state, never a raw `ENOENT` path. | `extensions/odd.ts`, `lib/odd-panel/odd-group.ts`, `lib/odd-panel/odd-listing.ts`, `lib/odd-panel/odd-view.ts`, `lib/odd-panel/odd-markdown.ts`, `lib/odd-panel/worktree-registry.ts` |
| Supporting seams | Shared theme/helpers, external editor suspend/resume, session worktree/ODD event associations. | `lib/shared/*`, `lib/extension-support/*`, `lib/odd-panel/odd-session.ts` |

## Behavior contracts

- The `/workspace` panel is titled `ODD Workspaces` (the command stays `/workspace`) and lists one
  row per ODD document of a managed worktree: the union of the worktree's registered ODD paths and
  the `odd/tasks/*.md` documents scanned on disk (registered paths only for closed/missing
  worktrees). Several rows may share one worktree path; each row shows its own ODD path, tasks
  counter and `finished`/`unfinished`/`in progress` tag (closed-not-finished is `unfinished` in the
  error color; closed+finished stays `finished`), and only the sessions attributed to that document
  (recorded `session_odds` touches, with a transcript-history backfill for older sessions). A
  worktree with no ODD document keeps a single row. A workspace/ODD row with zero attributed
  sessions is not listed — deleting its last session removes the row (the record stays). Worktree
  actions (restore, close, cleanup's only-list, lease) target the real workspace id behind a row,
  never the per-ODD row id; `o` opens the focused row's own ODD document and `Enter` opens the
  worktree path in `/files`. The current session's ODD row leads its worktree group and takes the
  initial focus. The status filter defaults to `in progress` and `F` cycles
  `in progress → finished → unfinished → all`; under `all` the header shows the three bucket counts,
  under a single filter only its own. A closed worktree's detail shows an aligned `close` fact row
  whose warning-role value is `worktree path removed (enter to restores)`, and the redundant
  `finished — all ODD tasks are done` sentence is never shown (the `finished` tag and tasks counter
  carry that state). A registered ODD path with no readable document anywhere (worktree file,
  kept-branch `git show`, or primary checkout) is dropped as a phantom: it never emits a standalone
  `tasks unknown` row, and a workspace whose registered paths none resolve emits no rows at all
  (not the no-ODD fallback row); a readable zero-task document is not a phantom and still shows
  `0/0`. A row's `open`/warning state comes only from other sessions' live entries — the current
  session's own heartbeat never marks its own non-current rows open (an entry with no session id
  counts as another live entry), while its live state still shows on its session row and detail.

- `/workspace` keeps the panel height stable: body rows are fit to the available viewport, the scope
  header and `esc` never move, and transient feedback (errors, notices, confirmations, busy) uses one
  clipped row under the header, blank when idle. Interactive choices/prompts use footer menus.
  Confirmations are short one-line summaries, not file lists, and the footer keeps keys only.
- The footer legend uses lowercase theme-colored words with `⇄ altern` first in every legend and no
  navigation-arrow token (`↑↓`, `move`, `navigate` are not advertised). `Tab`/`←`/`→` stay
  compatible accelerators along the focus path and switch between `Sessions` and `candidates` when a
  workspace has both.
- `Enter` on any open worktree row (root, primary, unmanaged) opens that worktree in `/files`;
  `Enter` on a candidate opens its child worktree in `/files`; closed rows keep `enter restore` with
  confirmation. Conversations are reached with `Tab`/`→`.
- Workspace search splits whitespace into fuzzy AND terms (`odd wortree` matches `odd-worktree`);
  candidate rows use label tokens, task label, or child id; row background/marker indicates selection.
- When another live session is active in a workspace (foreign lease, live open conversation/status),
  `[↵] resume` is hidden and Enter is a silent no-op; only `[X] delete` remains. `X close` is
  hidden and refused for any workspace whose session is live (current or another).
- Cleanup previews are summaries; zero-removal exits without confirmation; clean and force both skip
  workspaces and children with live sessions.
- `/files` scope lists only main + principal/root worktrees; candidates are reachable through
  `/workspace` inspect, and direct candidate inspection bypasses the scope step.
- `/odd` includes unregistered worktrees, never shows `a`/`r` scope/reload keys, and `alt+o` invokes
  the same handler as `/odd`. Its listing never draws documents from `git worktree list`
  entries Git flags `prunable` (directory gone) or `locked`, or from the ephemeral `.workers/<id>` /
  `.children/<id>` layouts, in any scope — a removed worker worktree's never-committed
  document can never enter the list. Every listed entry carries its checkout's branch (or
  HEAD sha when detached) as `branch`/`ref`; if the file is gone when selected, the reader
  falls back to that ref's Git object without switching branches, and if no blob exists it
  reloads/drops the row (neutral `(no longer available)`) instead of showing a raw path
  error. A shared-odd symlink whose target exists under the primary is read from disk
  normally. The closed-workspace branch fallback is unchanged.

## Depends on / used by

- Uses: `lib/registry/*`, `lib/odd/*`, `lib/agent-status.ts`, `lib/lifecycle/*`, `lib/session/*`,
  `lib/cleanup/*`, `lib/odd-parse` helpers, `@earendil-works/pi-tui` rendering/key helpers.
- Used by: `extensions/pi-workspaces.ts` (installs `/workspace`, `/workspace-status`, hooks),
  `extensions/files.ts`, `extensions/odd.ts`, `tests/pi/tui*`, `tests/files/*`, `tests/odd-panel/*`.

## See also

[Flows](flows.md) · [ODD worktrees](../odd-worktrees/README.md) · [Isolated delegation](../isolated-delegation/README.md) · [Workspace lifecycle](../workspace-lifecycle/README.md) · [Glossary](../../glossary.md)

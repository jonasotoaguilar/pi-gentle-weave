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
| `/odd` reader | Lists every worktree's ODD (most recent first, `s` alphabetical), search terms split on spaces (AND), fixed header for focused ODD (`tasks done/total · specs · log`), ✓/○ TUI task-row markers with success/warning roles, origin workspace label from registry when known, `/odd`/`alt+o` same command path. | `extensions/odd.ts`, `lib/odd-panel/odd-group.ts`, `lib/odd-panel/odd-listing.ts`, `lib/odd-panel/odd-view.ts`, `lib/odd-panel/odd-markdown.ts` |
| Supporting seams | Shared theme/helpers, external editor suspend/resume, session worktree/ODD event associations. | `lib/shared/*`, `lib/extension-support/*`, `lib/odd-panel/odd-session.ts` |

## Behavior contracts

- The `/workspace` panel is titled `ODD Workspaces` (the command stays `/workspace`) and lists one
  row per ODD document of a managed worktree: the union of the worktree's registered ODD paths and
  the `odd/tasks/*.md` documents scanned on disk (registered paths only for closed/missing
  worktrees). Several rows may share one worktree path; each row shows its own ODD path, tasks
  counter and `finished`/`in progress` tag, and only the sessions attributed to that document
  (recorded `session_odds` touches, with a transcript-history backfill for older sessions). A
  worktree with no ODD document keeps a single row. A workspace/ODD row with zero attributed
  sessions is not listed — deleting its last session removes the row (the record stays). Worktree
  actions (restore, close, cleanup's only-list, lease) target the real workspace id behind a row,
  never the per-ODD row id; `o` opens the focused row's own ODD document and `Enter` opens the
  worktree path in `/files`. The current session's ODD row leads its worktree group and takes the
  initial focus.

- `/workspace` keeps the panel height stable: body rows are fit to the available viewport, the scope
  header and `esc` never move, and transient feedback (errors, notices, confirmations, busy) uses one
  clipped row under the header, blank when idle. Interactive choices/prompts use footer menus.
  Confirmations are short one-line summaries, not file lists, and the footer keeps keys only.
- The footer legend names keys as glyphs: `↵` confirm, `⇆` focus/tab switch, `↑↓` navigate. `Tab`
  stays compatible and is never listed; `←`/`→` move along the focus path and, when a workspace has
  both `Sessions` and `candidates`, switch between those two tabs too.
- `Enter` on any open worktree row (root, primary, unmanaged) opens that worktree in `/files`;
  `Enter` on a candidate opens its child worktree in `/files`; closed rows keep `Enter restore` with
  confirmation. Conversations are reached with `⇆`/`Tab`/`→`.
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
  the same handler as `/odd`.

## Depends on / used by

- Uses: `lib/registry/*`, `lib/odd/*`, `lib/agent-status.ts`, `lib/lifecycle/*`, `lib/session/*`,
  `lib/cleanup/*`, `lib/odd-parse` helpers, `@earendil-works/pi-tui` rendering/key helpers.
- Used by: `extensions/pi-workspaces.ts` (installs `/workspace`, `/workspace-status`, hooks),
  `extensions/files.ts`, `extensions/odd.ts`, `tests/pi/tui*`, `tests/files/*`, `tests/odd-panel/*`.

## See also

[Flows](flows.md) · [ODD worktrees](../odd-worktrees/README.md) · [Isolated delegation](../isolated-delegation/README.md) · [Workspace lifecycle](../workspace-lifecycle/README.md) · [Glossary](../../glossary.md)

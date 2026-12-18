---
title: Workspace panels — flows
owner: TBD
sources:
  - lib/tui/**
  - extensions/files.ts
  - extensions/odd.ts
  - lib/commands.ts
  - lib/manager.ts
verified: f060f31
status: current
---

# Flows

## `/workspace` key action to outcome

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer
    participant C as component.ts
    participant A as actions.ts
    participant L as loader.ts
    participant M as manager.ts/commands.ts
    U->>C: key press (arrows/Tab/Enter/I/X/C/slash/Esc)
    alt pending confirm/prompt/choice
        C->>C: Enter submits run / Esc cancels and repaints
    else workspace list
        C->>A: openWorkspaceFiles / restore / close / cleanup callback
        A-->>C: ActionResult + optional outcome token
        C->>L: reload(allProjects) after actions that change state
        C->>C: setNotice(...) on the message row under the header
    else sessions/candidates tabs
        C->>A: resumeSession / inspectCandidate / integrate / discard / deleteSession
        A-->>C: ActionResult; ok switch or files outcome calls done()
    end
    C-->>U: repaint fixed-height frame or close overlay
    M->>M: /workspace performs recorded switch, opens /odd or /files target
```

Failures are values (`ActionResult.ok=false`) rendered as notices on the message row under the
header; the panel stays open and never throws into the host. Candidate integration/discard
confirmations are short one-line summaries and execute only after Enter. If another live session is active, resume Enter returns without a call or
notice.

## Candidate inspection in `/files`

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer
    participant W as /workspace component
    participant A as actions.ts
    participant M as manager.ts
    participant F as extensions/files.ts
    participant P as files picker
    U->>W: Tab to candidates, select row, Enter
    W->>A: inspectCandidate(id, childPath)
    A->>A: verify childPath exists
    A->>M: controls.openFiles(childPath)
    A-->>W: ok + planned files outcome
    W->>M: done() closes overlay
    M-->>U: /workspace returns outcome kind=files
    M->>F: openFilesAt(path)
    F->>F: bypass scope chooser; resolve checkout scope facts
    F->>P: mount picker on child worktree
    P-->>U: browse/preview/annotate child changes
```

## `/files` scope and search

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer
    participant F as filesExtension
    participant R as filesCheckouts/filesScopeLists
    participant V as scope view
    participant P as picker view
    U->>F: /files or alt+p (no args)
    F->>R: git worktree list + registry child paths
    R-->>F: registered roots excluding worker/verify children + loader for all roots
    F->>V: mount scope chooser (main + root worktrees)
    U->>V: select scope or press a to widen
    V-->>F: selected scope
    F->>P: mount picker with scope facts
    U->>P: type query with spaces / enter / tab / ctrl+e
    P-->>U: fzf AND filter results; insert @paths to editor or open external editor
```

If `/files` receives any argument, it reports `Unknown option "<arg>". Use /files with no argument.`
and mounts nothing. Candidate direct opening uses the internal exported `openFilesAt`, not the public
argument path, and worker children never appear in `default` or `all` lists.

## `/odd` open and render

```mermaid
sequenceDiagram
    autonumber
    actor U as Developer
    participant E as oddExtension (/odd or alt+o)
    participant G as groupOddDocs/odd-listing
    participant V as odd-view
    participant M as odd-markdown
    U->>E: /odd [name|path] or alt+o
    E->>V: mount overlay with loading state
    E->>G: discover ODD docs across worktrees (all scope)
    G-->>E: labelled groups/entries + origin names
    E->>V: applyGroups(...)
    V->>V: load focused document text, compute header stats, search terms
    V->>M: renderOddMarkdown(width, paint, emphasis, measure)
    M-->>V: styled lines incl ✓/○ task row markers
    V-->>U: frame with list, fixed ODD stats line, document body, keys footer
    U->>V: type search terms / s sort / o external / Esc close
```

Close and reopen is the refresh path; `a` and `r` keys are not bound. Long markdown is rendered once
per width and cached per entry; scroll keys move in-memory offsets only.

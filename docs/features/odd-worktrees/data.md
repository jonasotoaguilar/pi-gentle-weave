---
title: ODD worktrees — data model
owner: TBD
sources:
  - lib/registry/schema.ts
  - lib/types.ts
  - lib/odd/parse.ts
  - lib/odd/tags.ts
verified: f060f31
status: current
---

# Data model

```mermaid
erDiagram
    REPOSITORIES ||--o{ WORKSPACES : contains
    WORKSPACES ||--o{ WORKSPACES : parent_of
    SESSIONS ||--o{ SESSION_WORKSPACES : has
    WORKSPACES ||--o{ SESSION_WORKSPACES : holds
    WORKSPACES ||--o{ SNAPSHOTS : captures
    WORKSPACES ||--o{ DELEGATIONS : parent_or_child
    WORKSPACES ||--o{ INTEGRATIONS : child_result
    WORKSPACES ||--o| LEASES : leased_by

    REPOSITORIES {
        text id PK
        text common_dir UK
        text primary_path
        int created_at
    }
    WORKSPACES {
        text id PK
        text repository_id FK
        text kind
        text provenance
        text lifecycle
        text creation_state
        text display_name
        text naming_source
        text path
        text branch
        text base_revision
        text recovery_revision
        text git_admin_dir
        text primary_odd
        text associated_odds
        text active_odd
        text parent_workspace_id FK
        text pending_move
        int closed
        int created_at
        int updated_at
        int last_activity_at
    }
    SESSIONS {
        text id PK
        text repository_id FK
        text file
        text name
        text identity
        text intended_title
        int meaningful
        int created_at
        int last_activity_at
    }
    SESSION_WORKSPACES {
        int id PK
        text session_id FK
        text workspace_id FK
        text cwd
        int associated_at
    }
```

## Data dictionary

| Field | Type | Meaning | Valid values / notes | Written by |
|---|---|---|---|---|
| `repositories.common_dir` | text | Canonical Git common directory | unique | `registry.repositories.upsert`, `lib/git/repository.ts` |
| `repositories.primary_path` | text | Canonical protected primary checkout path | absolute path | `lib/git/repository.ts` |
| `workspaces.kind` | text | Workspace role | `root`, `worker`, `verify` (`WorkspaceKind` in `lib/types.ts`) | registry/lifecycle create |
| `workspaces.provenance` | text | How the workspace came to exist | `automatic`, `manual`, `external`, `delegated`, `adopted` | lifecycle create/adopt |
| `workspaces.lifecycle` | text | Runtime lifecycle/recovery state | `provisional`, `active`, `suspended`, `archived`, `missing` | lifecycle transitions/removal/restore |
| `workspaces.creation_state` | text | Creation progress persisted before Git side effects | `intent`, `created`, `failed` | `registry.workspaces.createIntent`, `markCreated` |
| `workspaces.display_name` | text | Display name derived from manual name or ODD slug | nonempty | `lib/naming/name.ts`, `lib/lifecycle/odd-workspace.ts` |
| `workspaces.naming_source` | text | Naming origin | `manual` or `odd` | `lib/lifecycle/create.ts` |
| `workspaces.path` | text | Absolute worktree path | root layout `<parent>/.pi-worktrees/<project>/<slug>-<short-id>`; candidate children `.../.workers/<id>` | `lib/naming/layout.ts` |
| `workspaces.branch` | text/null | Checked-out branch | nullable for detached/missing | lifecycle create/gitops |
| `workspaces.base_revision` | text/null | Revision workspace was created from | commit id or null | lifecycle create |
| `workspaces.recovery_revision` | text/null | Revision recorded for restore after archive/close | commit id or null | lifecycle removal/archive |
| `workspaces.git_admin_dir` | text/null | Git worktree admin directory used for identity marker checks | `<common>/worktrees/<name>` or null | `lib/git/worktrees.ts`, lifecycle create |
| `workspaces.primary_odd` | text (JSON) | Primary ODD ref `{path, aliases}` for an ODD-owned root workspace | canonical repo-relative `odd/tasks/*.md` | `registry.workspaces.setOdd` |
| `workspaces.associated_odds` | text (JSON) | Additional ODD refs attached to the workspace | `OddRef[]` | `registry.workspaces.setOdd`/association |
| `workspaces.active_odd` | text/null | Active ODD path | repo-relative path or null | registry patches, workspace create |
| `workspaces.parent_workspace_id` | text/null | Parent root workspace for child worktrees | FK workspace id or null | `lib/lifecycle/sub-workspace.ts` |
| `workspaces.pending_move` | text (JSON) | Planned relocation target/branch awaiting safe boundary | payload or null | lifecycle relocate |
| `workspaces.closed` | int/bool | Path removed/closed while record, ODD and sessions stay | `0`/`1` | lifecycle removal/restore |
| `workspaces.last_activity_at` | int (ms) | Recency timestamp | epoch ms | registry updates/session hooks |
| `sessions.file` | text/null | Pi session JSONL path | path or null | discovery/routing/identity |
| `sessions.identity` | text | Identity assignment outcome | `pending`, `preserved`, `assigned`, `unavailable` | `lib/session/identity.ts` |
| `sessions.intended_title` | text/null | Journaled intended title for interrupted naming recovery | string or null | `lib/session/title.ts`, `identity.ts` |
| `session_workspaces.cwd` | text | Historical cwd alias for an association | absolute path | `lib/session/route.ts`, discovery |
| `session_workspaces.associated_at` | int | Association timestamp | epoch ms | registry association append |

## ODD document format

- Feature file at `odd/tasks/<name>.md`: `# Title`, `## Specs` entries (`S<n>`, bullet or plain),
  `## Tasks`, optional `## Log` entries (`L<n>`, bullet or plain) (`lib/odd/parse.ts`).
- Current gentle-shell ODD base format: `## Tasks` bullets like
  `- T1 [x] S1 — ... Route: inline. Commit: `abc1234`` (and `- [x] **T1 — ...**` forms). The base
  done rule is a commit SHA (7-40 hex characters with at least one letter and one digit; existence
  is not checked) on the task; `[x]`/`done` alone is not done, and a value like `1` is not a SHA.
  Adding a new task without a commit SHA returns a finished ODD to active.
- Legacy compatibility (old pi-workspaces ODDs, not the base): a `## Tasks` table with `ID` and
  `Status` and/or `Commit`/`Commits` columns (or a `Task` column holding task IDs). `Commit` cells
  use the same SHA rule; an old `Status` cell keeps recognizing `done`, `✅` and `[x]` as a
  fallback. Tables without Status or Commit columns return `unavailable` instead of fabricating
  counts (`lib/odd/parse.ts`, `lib/odd/completion.ts`).
- `/workspace` progress, `/odd` header stats (tasks/specs/log) and task markers all read the same
  parser (`lib/tui/odd.ts`, `lib/odd-panel/odd-view.ts`, `lib/odd-panel/odd-markdown.ts`).
- Retention of closed workspace records/ODDs/sessions is indefinite in current code with no
  configurable TTL; any retention policy is `TBD (owner: maintainers)`.

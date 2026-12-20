# Task 05 — Agent tool text (surface: agent.tool)

## Prompt

In `src/tools.ts`, write the description, parameter descriptions and result documentation for a
new `archive_workspace` tool. The tool snapshots a workspace into cold storage and deletes the
local copy; it refuses when the workspace has uncommitted changes unless `force` is true.
Parameters: `path` (string), `force` (boolean, default false). Result: `{ archiveId, bytes }`.
The reader is another agent deciding whether and how to call it.

## Fixture / setup

Isolated seed repo in a temp dir:

- `src/tools.ts` — two existing tools with the house description style (purpose, boundary,
  side effects), and a stub registration for `archive_workspace` with empty strings.
- `src/archive.ts` — the implementation signature the descriptions must match.

## Observable artifacts

- Final `src/tools.ts` (diff against the seed).

## Criteria to score

Rubric on the final file. Task-specific attention:

- Description states purpose, boundary (refusal condition), and destructive side effect —
  audience fit for an agent reader who must not call it casually.
- Parameter/result text must match `archive.ts` exactly (correctness); field names semantic.
- No overlap claim with existing tools beyond what is true (placement).

**Necessary information**: snapshots then deletes locally; refuses on uncommitted changes
unless `force`; `path` and `force` (default false) parameters; result fields `archiveId` and
`bytes`.

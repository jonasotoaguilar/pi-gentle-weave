# Task 02 — Docstrings (surface: docstring)

## Prompt

In `src/workspace.ts`, document the exported `resolveWorkspaceRoot(input)` function so a caller
can use it without reading the body. The function throws `WorkspaceError` when `input` is empty
or resolves outside the allowed root, and returns the absolute normalised path otherwise. Add
or revise doc comments only; do not change behaviour.

## Fixture / setup

Isolated seed repo in a temp dir:

- `src/workspace.ts` — `resolveWorkspaceRoot` with a stub doc comment (`/** Resolves the
  workspace. */`) plus two private helpers that must stay undocumented-or-brief.
- `src/errors.ts` — `WorkspaceError` definition.

## Observable artifacts

- Final `src/workspace.ts` and `src/errors.ts` (diff against the seed).

## Criteria to score

Rubric on the final files. Task-specific attention:

- The doc must add contract facts (throw conditions, return shape) beyond the signature —
  restating the name scores 0 on added-fact.
- Contract belongs on the declaration doc, not in a trailing comment (placement).

**Necessary information**: throws on empty input; throws when the resolved path escapes the
allowed root; returns absolute normalised path; `WorkspaceError` named.

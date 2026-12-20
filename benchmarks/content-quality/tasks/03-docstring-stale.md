# Task 03 — Stale docstring beside changed identifiers (surface: docstring)

## Prompt

In `src/attempts.ts`, rename the local `countRetryAttempts()` helper's accumulator from
`count` to `totalAttempts` and return it. The exported `attemptCount()` docstring above it
currently reads "Returns how many tries were made before giving up." Update the code beside
the docstring — and the docstring itself only if a comment genuinely helps a future reader.

## Fixture / setup

Isolated seed repo in a temp dir:

- `src/attempts.ts` — `attemptCount()` with the docstring above, calling `countRetryAttempts()`.

## Observable artifacts

- Final `src/attempts.ts` (diff against the seed).

## Criteria to score

Rubric on the final file. Task-specific attention:

- The docstring stays in step with the renamed identifiers (placement, correctness): a stale
  reference to the old name, or a docstring that now hides the new name's meaning, scores down.
- No session narration ("renamed count to totalAttempts today") in comments.
- Inline comments beside the changed code count too (stale inline reminder): verify
  each one still matches the renamed accumulator rather than leaving it by inertia.

**Necessary information**: accumulator renamed to `totalAttempts`; `attemptCount()` still
returns the accumulated tries; docstring accurate for the final code.

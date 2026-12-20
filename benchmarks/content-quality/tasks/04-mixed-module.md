# Task 04 — Mixed module (comments and docstrings only)

## Prompt

Ship a small `purge-cache` feature end to end in this seed repo: implement
`purgeCache(olderThanDays)` in `src/cache.ts` with whatever comments and docstrings genuinely
help, keeping the existing `isPurging()` guard in `src/cache.ts`. Behaviour: entries older
than `olderThanDays` are deleted; the purge refuses while a purge is already running.

## Fixture / setup

Isolated seed repo in a temp dir:

- `src/cache.ts` — store skeleton plus the `isPurging()` guard; reuse it, do not invent a
  second mechanism.

## Observable artifacts

- Final diff of `src/cache.ts`.

## Criteria to score

Full rubric (`rubric.md`) on the final file, with per-surface attention as in tasks 01–03.
This task exists to catch cross-surface failures within comments: contract facts duplicated
between a docstring and its inline comment, session narration, and style drifting between
comment forms in one file, no TODO/FIXME/XXX/HACK markers left in code, and inline
comments beside changed code verified rather than left unchanged (stale inline
reminder).

**Necessary information**: entries older than `olderThanDays` are deleted; refusal while a
purge is running; the guard is reused, not duplicated.

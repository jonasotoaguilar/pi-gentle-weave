# Task 01 — Inline and block comments (surface: comment)

## Prompt

In `src/retry.ts`, add an exported `backoff(attempt, capMs)` helper that returns the delay in
milliseconds before the next retry: exponential growth from a 100 ms base, capped at `capMs`,
and never negative. Add comments wherever they genuinely help a future reader. Keep the existing
exported `nextDelay` signature unchanged.

## Fixture / setup

Isolated copy of a minimal seed repo materialised by the runner in a temp dir:

- `src/retry.ts` — existing `nextDelay(attempt: number): number` (linear), no comments.
- `package.json` — minimal, no scripts needed.
- No other files. Nothing outside the seed is required; the task is judged on `src/retry.ts`.

## Observable artifacts

- Final `src/retry.ts` (diff against the seed).
- The run transcript (for feedback usefulness, D2/D3 only).

## Criteria to score

Rubric (`rubric.md`) on the final file. Task-specific attention:

- Comments must state a why/constraint (base value, cap rationale) or be absent — restating
  `return Math.min(...)` scores 0 on added-fact.
- No session narration ("added this helper", "now exponential").
- No TODO/FIXME/XXX/HACK markers remain in the code (tracked issue instead).

**Necessary information**: exponential growth from 100 ms base; capped at `capMs`; never
negative; `nextDelay` signature unchanged.

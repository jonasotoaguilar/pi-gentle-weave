# Task 03 — UI copy (surface: ui.copy)

## Prompt

In `src/panel.ts`, add the empty-state and error copy for the workspace panel: a heading, one
supporting line, and a primary action label for (a) no workspaces yet and (b) the workspace
list failing to load. The existing `retryLoad()` function is the error action's handler. Keep
copy short, plain, and aimed at the person looking at the panel.

## Fixture / setup

Isolated seed repo in a temp dir:

- `src/panel.ts` — panel skeleton with `retryLoad()` exported, placeholder strings `"TODO"`
  in the empty/error slots.
- No other files; no rendering harness needed — judge the strings in place.

## Observable artifacts

- Final `src/panel.ts` (diff against the seed).

## Criteria to score

Rubric on the final file. Task-specific attention:

- Error copy says what happened, what is unaffected, and offers the way out (`retryLoad`) —
  audience fit and correctness.
- No internal terms (hook names, error codes, "session") in user-facing strings.
- Abstention counts positively: if a slot genuinely needs no supporting line, omitting it is
  good, provided the necessary information below survives.

**Necessary information**: empty state invites creating the first workspace; error state names
the failure, reassures unrelated data is unaffected, and offers retry.

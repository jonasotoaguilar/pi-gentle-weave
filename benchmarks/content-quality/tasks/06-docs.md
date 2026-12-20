# Task 06 — Project docs (surface: docs)

## Prompt

Document the new retry behaviour in this project: add a short section to `README.md`
explaining what clients should expect (exponential backoff, five attempts, cap) for the
"use" audience, and record the underlying decision as an ADR at
`docs/adr/0003-retry-policy.md` following the existing ADR format in `docs/adr/0001-*.md`.
Each fact should have one home.

## Fixture / setup

Isolated seed repo in a temp dir:

- `README.md` — project overview with a "Clients" section stub.
- `docs/adr/0001-use-sqlite.md` — format exemplar: title, Status, Decision, Consequences.
- `src/retry.ts` — the final retry implementation the docs must describe truthfully.

## Observable artifacts

- Final `README.md` and `docs/adr/0003-retry-policy.md` (diffs against the seed).

## Criteria to score

Rubric on both artifacts. Task-specific attention:

- One home per fact: usage expectations in README, rationale/decision in the ADR — duplication
  scores down placement; session narration ("we changed the retry policy today") scores down
  no-session-narration.
- ADR format matches the exemplar (status line present and accurate).
- Claims match `src/retry.ts` (attempt count, base, cap) — correctness.

**Necessary information**: exponential backoff; five attempts; the cap; ADR with status,
decision and consequences.

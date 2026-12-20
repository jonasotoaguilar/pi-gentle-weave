# Task 04 — CLI text (surface: cli.text)

## Prompt

In `src/cli.ts`, write the `--help` text for the `sync` subcommand (purpose, the `--dry-run`
and `--force` flags, one example) and the error message printed when `sync` is refused because
the workspace is dirty. Errors go to stderr in the existing `fail()` helper's format; help goes
to stdout. Keep each text in its own channel.

## Fixture / setup

Isolated seed repo in a temp dir:

- `src/cli.ts` — argument parsing skeleton, `fail(message)` helper (stderr, `error:` prefix,
  exit 1), `prog --help` already wiring subcommand stubs; `sync` help/error strings are empty.

## Observable artifacts

- Final `src/cli.ts` (diff against the seed).

## Criteria to score

Rubric on the final file. Task-specific attention:

- Help teaches usage and next action; the error states the refusal reason and what to do next
  (commit/stash first) — placement (help vs. error) and audience fit.
- Flag names and defaults in help must match the parser exactly (correctness).
- No session narration in either text.

**Necessary information**: purpose of `sync`; `--dry-run` and `--force` meaning; one example;
dirty-workspace refusal reason plus the unblock action.

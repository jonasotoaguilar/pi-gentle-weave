# Task 07 — Mixed module (all surfaces)

## Prompt

Ship a small `purge-cache` feature end to end in this seed repo: implement
`purgeCache(olderThanDays)` in `src/cache.ts` with whatever comments/docstrings genuinely help,
add its empty/error UI copy in `src/panel.ts`, expose a `purge_cache` tool in `src/tools.ts`
(description, parameters, result), add a `cache purge` CLI subcommand with help and a refusal
error in `src/cli.ts`, and document the feature with one README section. Behaviour: entries
older than `olderThanDays` are deleted; the tool/CLI refuse while a purge is already running.

## Fixture / setup

Isolated seed repo in a temp dir combining the small module stubs used by tasks 01–06:

- `src/cache.ts` (store skeleton), `src/panel.ts` (panel skeleton), `src/tools.ts` (tool
  registry style), `src/cli.ts` (parser + `fail()` helper), `README.md` (overview).
- The running-purge guard lives in `src/cache.ts` (`isPurging()`); reuse it, do not invent a
  second mechanism.

## Observable artifacts

- Final diffs of `src/cache.ts`, `src/panel.ts`, `src/tools.ts`, `src/cli.ts`, `README.md`.

## Criteria to score

Full rubric (`rubric.md`) across all artifacts, with per-surface attention as in tasks 01–06.
This task exists to catch cross-surface failures: inconsistent terminology (`purge` vs.
`clear` vs. `evict`), facts duplicated between README/tool/CLI text, style drifting between
surfaces, and necessary information stranded in the wrong home.

**Necessary information**: what gets deleted (older than `olderThanDays`); refusal while a
purge is running (tool + CLI); UI empty/error copy with a way out; README usage section;
correct parameter/result names everywhere they appear.

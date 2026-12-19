# Skill-hook reset on compaction

Feature: `skill-hooks-compact-reset`.

## Specs

- **S1** — `session_compact` resets the skill-trigger session (a fresh trigger session: every pending/settled/known skill is cleared), so every skill hook can fire again after a compaction. The commit-size reminder reset is unchanged.
- **S2** — Within one reminder window each hook still fires at most once and settles when the skill is read (`read` of its `SKILL.md` or `/skill:<name>`).

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Reset the trigger session in the `session_compact` handler of `extensions/pi-workspaces.ts` and add a wiring test | S1, S2 | inline | 3548f384 |

## Log

- **L1** (user): "Igual estos hooks seria solo una vez y se desactivan si leyo la skill se supone, pero sse reinicia tras compactar, ahi el hook se vuelve a activar."
- **L2** (evidence): T1 in commit 1; `tests/pi/skill-hooks.test.ts` 7 tests pass, full suite green, typecheck and biome clean.

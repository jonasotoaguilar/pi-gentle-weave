# pr-strategy mode surfaced on skill read

## Specs

- **S1** — The active `/pr-strategy` mode reaches the agent when it reads the `pr-strategy` skill: a `tool_result` hook appends one line `mode active: <mode>` at the end of the model-visible `read` result for `.../pr-strategy/SKILL.md`, read fresh from the repository mode file at that moment. Reading the skill again later shows a changed mode; a session that never re-reads keeps the mode it read. User: "cuando se detecte que leyó la skill pr-strategy con tool read se le inyecta al final el 'mode active'".
- **S2** — The previous per-turn `before_agent_start` system prompt injection is removed (it rewrote the whole prompt and was the wrong surface). The `pr_publish` description/guidelines stay static and carry no `mode active:` text; their wording names the skill read as the source of the live active-mode line. The skill states the new source once (`mode active: <mode>` appended on read) and keeps the Decision Gates table as the only decision rule.
- **S3** — `pr_publish` keeps its live enforcement: it re-reads the mode at call time and refuses a strategy the active mode forbids, naming `mode active: <mode>`.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Replace the `before_agent_start` hook with a `tool_result` hook on the pr-strategy skill read and update wording/tests | S1, S2, S3 | worker | 9d124e0 |

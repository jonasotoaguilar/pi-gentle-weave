# content-quality skill injection

Single-file content-quality skill plus worker-prompt injection of its absolute path when the
content-quality hook is active.

## Specs

- **S1** — user, verbatim: "bien haremos lo siguiente, si hook esta activo de content quality, en hook a de toool subagent run si es un worker interceptaremos antes su promt." — with the content-quality hook active, the `tool_call` hook for `subagent_run` intercepts a worker launch and rewrites its prompt (`task`/`prompt`) before the tool runs.
- **S2** — user, verbatim: "veremos si tiene esa seccion de skill to load, si la tiene revisaremos si incluye la skill de content-quality, si no la tiene se le agrega. Y si ni siquiquiera tenia la seccion de skills to load, le agremamos la seccion y la skill de conten quality al final." — if the prompt already has `## Skills to load before work`, keep it and add the missing skill path; otherwise append the section with the skill path at the end.
- **S3** — user, verbatim: "skills/content-quality/SKILL.md es el path absoluto recuerda" — the injected path is the absolute `skills/content-quality/SKILL.md` path of this package, written as a backticked bullet.
- **S4** — user, verbatim: "pero lo idea es dearlo en solo un buen skill.md pues son varios toknes de contexto" and "ahi en la skills son las reglas, como esta construidos y hooks y demas, lo tecnico no importa, debe ser precisa, la idea es que al leer la skill haga bien los comentarios inline, cosa que nunca lleguen a saltar esos hooks de alertar comentarios si la lee y sigue" — the content-quality skill ships as one compact, precise `SKILL.md` written for an LLM (docs/llm-messages.md style) with no references folder; technical citations/sources move out of the agent-loaded skill into feature docs.
- **S5** — user, verbatim: "es para llm como dicen lo docs y demas" — the skill follows the repo's LLM-facing rules: imperative, one rule per line, positive phrasing, explicit scope, unique facts, compact budget.

## Tasks

- T1 | S4, S5 | inline | done — aae96e8 (single compact SKILL.md, 3,728 bytes, references removed)
- T2 | S4, S5 | inline | done — aae96e8 (sources moved to `docs/features/content-quality/sources.md`; skill tests and feature docs updated)
- T3 | S1, S2, S3 | inline | done — 0356cd7 (`lib/content-quality/delegation-skill.ts` + extension wiring after interception)
- T4 | S1, S2, S3 | inline | done — 0356cd7 (unit tests + `tool_call` hook tests; checks green)

## Log

- **L1** (user): "bien, hay que manejar eso de que es puro ruido, si al final no las sigue no sirve de nada. revisa gentle shell, las reglas de manejo de skills creo que al delegar deberia agregar una seccion de lioading skill o algo asi al prompt del final o no?"
- **L2** (user): "bien haremos lo siguiente, si hook esta activo de content quality, en hook a de toool subagent run si es un worker interceptaremos antes su promt. veremos si tiene esa seccion de skill to load, si la tiene revisaremos si incluye la skill de content-quality, si no la tiene se le agrega. Y si ni siquiquiera tenia la seccion de skills to load, le agremamos la seccion y la skill de conten quality al final. Asi hacemos que su trabajo la lea y siga y si salta hook sabra mejor como manejarlo."
- **L3** (user): "igual revisaria la skill, la encuetro algo extensa skill+referencias, cuando la disenaste usaste nuestras docss y skill improver y skill-diet?"
- **L4** (user): "skills/content-quality/SKILL.md es el path absoluto recuerda"
- **L5** (user): "ahi seria la skill y referencias, a menos que la optimizemos y dejemos solo con skill.md que seria lo ideal, pero sino es posible ahi en la inyencion tambien va la ruta de la referencia de la skill"
- **L6** (user): "pero lo idea es dearlo en solo un buen skill.md pues son varios toknes de contexto"
- **L7** (user): "ahi en la skills son las reglas, como esta construidos y hooks y demas, lo tecnico no importa, debe ser precisa, la idea es que al leer la skill haga bien los comentarios inline, cosa que nunca lleguen a saltar esos hooks de alertar comentarios si la lee y sigue"
- **L8** (user): "es para llm como dicen lo docs y demas"
- **L9** (decision): injection lives in a pure lib module with unit tests, wired in the extension after `interceptDelegation` passes, so the intercepted path rewrite cannot rewrite the injected absolute skill path.
- **L10** (decision): `## Skills to load before work` entries are backticked bullets (`- \`<abs path>\``) matching the gentle-shell template.
- **L11** (evidence): T1/T2 committed as aae96e8. New single-file skill 3,728 bytes (≤ 4,000 budget), references folder removed, citations and tiers in `docs/features/content-quality/sources.md`, README and skill tests updated. Focused suite (skill, delegation-skill, pi content-quality) 41 passed, full suite 209 files / 2665 passed, `npm run typecheck` clean, `biome check .` exit 0 (warnings only).
- **L12** (evidence): T3/T4 committed as 0356cd7. Injection runs after `interceptDelegation` (blocked calls never reach it), gated on the active content-quality profile and only for worker entries; fail-open. Same checks as L11 after the second commit: 41 focused passed, 209 files / 2665 tests passed, typecheck clean, biome exit 0.
- **L13** (decision): slice boundary for delivery: two commits on `feat/content-quality-skill-injection` (aae96e8 skill, 0356cd7 injection), 731 authored changed lines total past the ~400-line reminder; no push, PR or merge performed.

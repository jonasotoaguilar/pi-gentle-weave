# Chained PR tracker: chain-level body, compact fallback, and no tracker dependency on the first layer

## Specs

- **S1** — In `feature-branch-chain` the first layer PR's `Chain Context` table shows no dependency on the tracker: `Depends on` is `—` (the tracker is an empty anchor commit; the `Tracker PR` row and `Base` already name it). Later layers keep `Depends on` = previous layer PR; `Follow-up` unchanged. User: "[Image#5] un error, cuando es tracker estrategia, la primera no depende de la tracker, ese es un error pues la traker viene vacia, ahi la primera seria \"-\" no depennde de ninguna, es solo un detalle."
- **S2** — `chained_pr` build accepts an optional `body` of exactly two non-empty sections `[whatAndWhy, tested]` (build-only, like `checks`; refresh rejects it as a build input). For `stacked-to-main` it is ignored. For `feature-branch-chain` the tracker PR's `## What and why` and `## How it was tested` are exactly those two sections, describing the whole chain; the generated `Chain Context`, `Chain Overview` and checklist are unchanged. User: "si poner de campo opcional body con una array de 2 (what an why y tested) que serian los 2 bloques variables, body seria opcional, si es stacked pr la estrategia no hace nada con el, pero si se feacture pr la estrategia lo ocupa para escribir el esa parte de la pr tracked, que ahi ese body seria el wath an why y el tested de toda la cadena o sea el total de cambios".
- **S3** — When `feature-branch-chain` runs without `body`, the tracker lists a compact one-line-per-layer summary (`#PR subject`, no per-layer prose) instead of aggregating every layer's sections. User choice: "Fallback compacto: lista de capas (1 línea c/u)".
- **S4** — The chain-level `body` is persisted in the tracker anchor commit message (the plugin-created empty anchor commit) so `chained_pr` refresh re-renders the tracker body from it and never loses it; a tracker branch without a recorded body refreshes to the compact fallback. User choice: "En el commit ancla del tracker (recomendado)".
- **S5** — The chained-pr skill states the new optional `body` in the build call shape and instructs: fill it only when the strategy is `feature-branch-chain`, with the whole chain's what-and-why and how-it-was-tested. User: "y ahi lo ponemos en la skill que solo complete ese campo si escogio esa estrategia siempre y que represtan el de toda la cadena".

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Tracker layer body and Chain Context dependency fix (`lib/chained-pr/body.ts`) | S1 | worker | b40364c |
| T2 | Optional chain `body` input, anchor-commit persistence, refresh re-read, compact fallback (`lib/chained-pr/publish.ts`, `lib/chained-pr/body.ts`, `extensions/chained-pr.ts`) | S2, S3, S4 | worker | b40364c |
| T3 | Skill text for `body` (`skills/chained-pr/SKILL.md` + references) | S5 | worker | b40364c |

## Log

- **L1** (user): "[Image#5] un error, cuando es tracker estrategia, la primera no depende de la tracker, ese es un error pues la traker viene vacia, ahi la primera seria \"-\" no depennde de ninguna, es solo un detalle."
- **L2** (user): "[Image#6] lo otro es el diseno de la tracker, esto ayudame a diensarlo, actualemente lo que hace al parece es obtener poner cada commit y su what an why, pero mira lo extenso que quedo, y aca afueron 3 pero si fuera mas quedaria peor, hay que disenar como afrontarlo, si poner de campo opcional body con una array de 2 (what an why y tested) que serian los 2 bloques variables, body seria opcional, si es stacked pr la estrategia no hace nada con el, pero si se feacture pr la estrategia lo ocupa para escribir el esa parte de la pr tracked, que ahi ese body seria el wath an why y el tested de toda la cadena o sea el total de cambios, y ahi lo ponemos en la skill que solo complete ese campo si escogio esa estrategia siempre y que represtan el de toda la cadena."
- **L3** (evidence): the bug is `lib/chained-pr/body.ts:636` (first layer in feature-chain renders the tracker PR number as `Depends on`); the bloat is `aggregatedDescriptionSections` (`body.ts:497-508`); the tracker anchor commit is created at `publish.ts:607-620`; tool schema at `extensions/chained-pr.ts:199-250`; tests pinning at `tests/core/chained-pr/body.test.ts:666-699,723-790`, `tests/core/chained-pr/publish.test.ts:247-252`, `tests/pi/chained-pr-tool.test.ts:420-466`.
- **L4** (user choices): fallback without `body` = compact one-line-per-layer list; `body` persisted in the tracker anchor commit message.
- **L5** (evidence): RED first (14 failures) across tests/core/chained-pr/{body,publish,refresh}.test.ts and tests/pi/chained-pr-tool.test.ts; GREEN: focused chained-pr 11 files / 214 tests (12 files / 232 with the skill suite); full npm run lint (0 errors), npm run typecheck, npm test 170 files / 2068 tests passed. Commit b40364c.

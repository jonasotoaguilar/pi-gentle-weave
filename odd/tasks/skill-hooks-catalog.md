# Skill hook catalog and commit-size reminder

Feature: `skill-hooks-catalog`. Branch `feat/skill-hooks-catalog`, base `main`.

## Specs

- **S1** — The extension keeps a global hook catalog at `~/.agents/hooks.json` (path overridable with `PI_WORKSPACES_HOOKS_FILE` for tests): created when missing, updated when present, written already formatted (2-space JSON plus trailing newline). User: "en global ~/.agents crea un hooks.json si no exsite, si existe lo actualiza, archivo se crea y escribe ya formateada todo el catalogo de skills de pi, las que estan en .agents, las de paquetes internos de pi o pluginns."
- **S2** — Flat document keyed by hook name (the skill name). Entry: `enabled`, `path` (the `SKILL.md`), `prompt` (list of strings), `pretool` and `posttool` (objects keyed by tool: `bash`, `read`, `write`, `edit`) holding match strings. User: "chainded-gh { enabled: true path: xxx, promtp: pretool: postool }" plus decision "Plano por nombre".
- **S3** — `enabled` defaults to `true`; `enabled: false` turns that hook off at session start and an update never flips it back. User: "enabled es por defecto true, si es false ese hook se apaga osea en sesion start no se carga, asi podemos apagarlo sin necesidad de borrar el hook."
- **S4** — `pretool` rules refuse the matching tool call once with the reminder as the reason; `posttool` rules send a reminder after the tool ran and never block; `prompt` rules match the user's prompt. User: "pretool es los que bloqueaba creo, que revisaaba algo condicion y si no cumple bloquea esa tool del hook, postool es despues de esa tool, seria un recordatorio, no bloquea. Prompt solo los que buscas coinciedencas palabras/caracteres en los input usuarios mensajes."
- **S5** — The catalog lists every skill the host loaded (`before_agent_start` `systemPromptOptions.skills`): one entry per skill with `enabled: true`, its `path` and whatever its hooks folder contributes; empty lists when nothing.
- **S6** — Each skill's `hooks/triggers.json` only feeds the catalog; an update is additive: it never deletes or overwrites user-added hooks, user values, unknown keys or `enabled: false`, and adds missing strings without duplicates. User: "igual revisa en skills la carpeta hook, pero los revisas para armar o actualiza el hooks.json, no pisando/borrando los hooks que tiene, para que siagrego manual usuario no lso borres o reemplaze, se sumen nomas (sin repetirllos claro)."
- **S7** — Session start consumes the catalog (never the per-skill folders); a document that is not a valid JSON object is left byte-untouched and contributes no triggers; a malformed entry is skipped without breaking its siblings.
- **S8** — Purpose: add hooks by hand for Pi plugin packages that cannot carry a `hooks` folder. User: "esa es mi idea, asi puede agregar hooks a paquetes de plugin de pi los cuales no puede crearles carpeta hook dentro"
- **S9** — Commit reminder guard on the `bash` tool result: after a `git commit` ran, measure the commit's authored changed lines (added + deleted from `git show --numstat --format= HEAD`, lock files excluded); when more than 400, send a reminder and never block. User: "un guard de commits recordatorios, que cuando haga un commit si es de mas de 400 lineas de cambios salga un recordatorio de \"recomendado commits de maximo 400 lineas, limite de 800\"" and "coomit captura de tool bash".
- **S10** — The reminder text is in English and optimized for the LLM (imperative, short, names both thresholds): max 400 changed lines recommended, hard limit 800. User: "en ingles y optimiza el mensaje para llm claro, ya sabes como investigaste antes".
- **S11** — The reminder fires at most once per session; it resets and can fire again only after a compaction (`session_compact`). User: "un recordatorio que sale solo una vez si es de mas de 400 lineas, se resetea y puede salir denuevo solo tras compactaciones".

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Pure modules: `lib/skills/hook-catalog.ts`, `lib/skills/skill-triggers.ts`, `lib/git/commit-size.ts` and unit tests | S1, S2, S5, S6, S7, S9, S10 | worker | `9ec89e2` |
| T2 | Extension wiring: `before_agent_start` catalog + prompt, `tool_call` pretool, `tool_result` posttool/read-settle/commit reminder, `input` invocation settle, `session_compact` reset, `lib/api.ts` event types, wiring tests | S3, S4, S7, S8, S9, S11 | worker | `6e71500` |
| T3 | Docs: `docs/llm-messages.md`, `docs/design.md`, `README.md` | S1-S11 | inline | 4 |
| T4 | `candidate_changes`: authorize associated root parent, truthful refusals, compact tool-only description, variable-only completion block | S8 (workflow) | worker + inline | `1ef0e30` |
| T5 | Message compaction found by the whitespace audit (odd-worktree announcement, integration/messageContent/tool_result joins) | S2, S10 | inline | `6e71500` |

## Log

- **L1** (user): "otro detalle que agregaria al plugin es un guard de commits recordatorios, que cuando haga un commit si es de mas de 400 lineas de cambios salga un recordatorio de \"recomendado commits de maximo 400 lineas, limite de 800\", un recordatorio que sale solo una vez si es de mas de 400 lineas, se resetea y puede salir denuevo solo tras compactaciones"
- **L2** (user): "coomit captura de tool bash"
- **L3** (user): "en ingles y optimiza el mensaje para llm claro, ya sabes como investigaste antes"
- **L4** (user correction, scope): the project is `pi-workspaces`; `odd-worktree` was only the example consulted for the skill-trigger design ("estamos en este proyecto, worktree+ era del ejemplos"). The implementation mistakenly put in `odd-worktree` was reverted there (branch deleted, `main` clean at `12e9b9a`).
- **L5** (decisions): flat schema by name; additive union merge; catalog lists every host-loaded skill; commit metric = added+deleted excluding lock files; reminder message English and LLM-optimized.

- **L6** (evidence): T1 `9ec89e2`, T2 `6e71500`, T4 `1ef0e30`; T3 docs commit 4. `npx vitest run` 1377 tests / 137 passed files; `npm run typecheck` clean; touched-file `biome check` clean. Slice boundary recorded: 3327 authored lines across 3 commits (feature code+tests+docs together; delivery shape pending when publishing). Audit findings left open: idle completion duplicate block in `context` (decision), system-prompt `\n\n` framing (Markdown needs the blank line before the heading).

- **L7** (final): terse candidate_changes output and 3-line contract description in dd00305; full suite 1377 tests / 137 files pass, typecheck clean, biome clean on touched files.
- **L8** (delivery): 3479 authored lines across 6 commits on skill-hooks-catalog since origin/main; slice boundary recorded (feature built as one delivery: pure libs, wiring, candidate_changes fix, docs; PR opened and merged as the delivery shape).

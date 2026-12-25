# Commit format prompt appended to the system prompt

Feature: `commit-format-prompt`. Base `main` (`485de41`); the ODD route creates the worktree and branch for this document.
Prompt asset `assets/prompt/commit-message.md` is appended to `event.systemPromptOptions.appendSystemPrompt` at every `before_agent_start`; base and Gentle Shell prompts stay byte-for-byte untouched.

## Specs

- **S1** — The commit message format lives in `assets/prompt/commit-message.md` as readable, editable markdown matching the commit guard: conventional subject with allowed types and optional lowercase `a-z0-9._-` scope (no commas or spaces), non-empty `What and why:` and `How it was tested:` body sections written one paragraph per line, and a trailing `Risk:` line in the final paragraph preceded by a blank line, shown as a template only with no concrete example (per L6/L7) and only a `type` note (per L10). The file ships in the package (`package.json` `files`).
- **S2** — On `before_agent_start` the chained-PR extension appends the prompt at the end of `event.systemPromptOptions.appendSystemPrompt`, preserving the base/Gentle Shell system prompt (`event.systemPrompt` untouched) and any existing append text byte-for-byte; appending twice to the same options is a no-op; a missing options object or missing/unreadable asset fails open without throwing.
- **S3** — The commit guard subject format reference states the scope restriction precisely: `(scope) optional lowercase a-z0-9._- only (no commas or spaces)`. A comma in the scope is rejected with that wording; existing guard behavior is otherwise unchanged.
- **S4** — Tests cover the asset content, append-only/idempotent prompt injection, the `before_agent_start` hook registration, the scope error wording and the package/architecture expectation; README and the PR-publishing feature doc name `assets/prompt/commit-message.md` and the additive append behavior.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Add the prompt asset, prompt loader/append helper, chained-PR before_agent_start hook, guard wording, package files entry, tests and docs | S1-S4 | inline | d420080 |

## Log

- **L1** (user): "[Image#1] [Image#2]revisa igual el sistema de commits y guards, no tiene sentido que tras un error se vuelva a equivocarse, analiza la sesion para encontrar estas fallas. Quizas hasta agregar a orchetrartor en algun prompt pequeno del formato en sesion start al system prompt, como que le agrgue una session al final asi se comitea, para que ni llegue a saltar el error. Bien preciso segun skill llm"
- **L2** (user): "y el prommpt en assets/prompt/.md para facil lectura y edicion, igual investiga si funcionaria, que se agregue a lo de gentle shell o promot base al final, no lo reemplace ni modifique"
- **L3** (session analysis): the session has two commit-guard blocks: line 190 missing `What and why:` / `How it was tested:` and the `Risk:` trailer, and line 639 subject `fix(security,resilience): ...` rejected because the scope contained a comma; each next valid retry succeeded. The commit format only existed in docs and in the guard refusal, never in the session system prompt, so the first error was unavoidable and the long refusal paragraph let the subject scope rule slip on a later commit. `CONVENTIONAL_SUBJECT_FORMAT` said `optional lowercase a-z0-9._-` without naming the comma/space restriction.
- **L4** (investigation): Pi `before_agent_start` exposes mutable `event.systemPromptOptions.appendSystemPrompt` (rendered as the `<addendum>` section; base/custom prompt bytes untouched). Gentle Shell extensions use the same `appendSystemPrompt` channel via `appendSystemPromptOnce`, and its bridge forwards structured `systemPromptOptions` while dropping returned replacement `systemPrompt`. Appending there works across providers and is idempotent; returning `systemPrompt` would replace the prompt and instruments differently. Pi's `buildSystemPrompt` test confirmed base prompt content is preserved and the addendum is added separately.
- **L5** (evidence): T1 committed in `d420080`. Parent tightened the prompt asset to a compact shape (~100 words plus one copyable example that passes the guard) and ran typecheck, biome check (exit 0), focused 5 files / 121 tests, full suite 212 files / 2786 tests passed. Risk: item 3.
- **L6** (user): "[Image#3] mal, no pongas para que es, sino que va, no aporta nada decir que es para la pr, sino que va ahi"
- **L7** (user): "y no pongas ejemplo es para llm, pon la template nomas. COnventicional commits, 2 secionciones y risk"
- **L8** (independent verifier round 1 + corrections): S1 and S3 met; S2 unmet (append skipped when the existing addendum quoted the asset earlier instead of at its end) and S4 unmet (docs overstated the end-append guarantee and the `verified:` SHA was a non-ancestor). Fixes: append idempotence checks whether the existing addendum ends with the prompt, with a verifier regression test; README/PR-publishing docs say the prompt is appended to `appendSystemPrompt` (rendered as Pi's addendum section); the prompt asset is a template only (no concrete example) with field-content bullets and a guard-shape validation test that substitutes placeholders; `verified:` set to this fix commit.
- **L9** (evidence): Fix commit `e3774fe`; `docs/features/pr-publishing/README.md` `verified` points to `e3774fe` (ancestor containing the asset).
- **L10** (user): "- /home/jona/dev/projects/.pi-worktrees/pi-gentle-weave/commit-format-prompt-bf1c/assets/prompt/commit-message.md:17-18 · 3 sobra, y lo de risj ponlo arriba como las otras 2 con <> de hecho diria que hasta sobra, el prompt base ya dioce que es riosk, no duplicar logica ni ponerle ahi none para que piense que es siempre none. solo dejar type y scope que son definciones, de ehcho la de scope igual esta mal, le pone formato y no que es, scope sobra, scope ya dice qe es, dejarua siolo type como nota"
- **L11** (evidence): Prompt trim committed in `870817b`; the prompt asset now holds only the placeholder template and the type note. Full suite 212 files / 2787 tests passed, typecheck and biome check exit 0; docs `verified` points to `870817b`.

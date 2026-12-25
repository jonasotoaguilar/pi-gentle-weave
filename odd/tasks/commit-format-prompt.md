# Commit format prompt appended to the system prompt

Feature: `commit-format-prompt`. Base `main` (`485de41`); the ODD route creates the worktree and branch for this document.
Prompt asset `assets/prompt/commit-message.md` is appended to `event.systemPromptOptions.appendSystemPrompt` at every `before_agent_start`; base and Gentle Shell prompts stay byte-for-byte untouched.

## Specs

- **S1** — The commit message format lives in `assets/prompt/commit-message.md` as readable, editable markdown matching the commit guard: conventional subject with allowed types and optional lowercase `a-z0-9._-` scope (no commas or spaces), non-empty `What and why:` and `How it was tested:` body sections written one paragraph per line, and a trailing `Risk:` line in the final paragraph preceded by a blank line, with a copyable template. The file ships in the package (`package.json` `files`).
- **S2** — On `before_agent_start` the chained-PR extension appends the prompt at the end of `event.systemPromptOptions.appendSystemPrompt`, preserving the base/Gentle Shell system prompt (`event.systemPrompt` untouched) and any existing append text byte-for-byte; appending twice to the same options is a no-op; a missing options object or missing/unreadable asset fails open without throwing.
- **S3** — The commit guard subject format reference states the scope restriction precisely: `(scope) optional lowercase a-z0-9._- only (no commas or spaces)`. A comma in the scope is rejected with that wording; existing guard behavior is otherwise unchanged.
- **S4** — Tests cover the asset content, append-only/idempotent prompt injection, the `before_agent_start` hook registration, the scope error wording and the package/architecture expectation; README and the PR-publishing feature doc name `assets/prompt/commit-message.md` and the additive append behavior.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Add the prompt asset, prompt loader/append helper, chained-PR before_agent_start hook, guard wording, package files entry, tests and docs | S1-S4 | inline | |

## Log

- **L1** (user): "[Image#1] [Image#2]revisa igual el sistema de commits y guards, no tiene sentido que tras un error se vuelva a equivocarse, analiza la sesion para encontrar estas fallas. Quizas hasta agregar a orchetrartor en algun prompt pequeno del formato en sesion start al system prompt, como que le agrgue una session al final asi se comitea, para que ni llegue a saltar el error. Bien preciso segun skill llm"
- **L2** (user): "y el prommpt en assets/prompt/.md para facil lectura y edicion, igual investiga si funcionaria, que se agregue a lo de gentle shell o promot base al final, no lo reemplace ni modifique"
- **L3** (session analysis): the session has two commit-guard blocks: line 190 missing `What and why:` / `How it was tested:` and the `Risk:` trailer, and line 639 subject `fix(security,resilience): ...` rejected because the scope contained a comma; each next valid retry succeeded. The commit format only existed in docs and in the guard refusal, never in the session system prompt, so the first error was unavoidable and the long refusal paragraph let the subject scope rule slip on a later commit. `CONVENTIONAL_SUBJECT_FORMAT` said `optional lowercase a-z0-9._-` without naming the comma/space restriction.
- **L4** (investigation): Pi `before_agent_start` exposes mutable `event.systemPromptOptions.appendSystemPrompt` (rendered as the `<addendum>` section; base/custom prompt bytes untouched). Gentle Shell extensions use the same `appendSystemPrompt` channel via `appendSystemPromptOnce`, and its bridge forwards structured `systemPromptOptions` while dropping returned replacement `systemPrompt`. Appending there works across providers and is idempotent; returning `systemPrompt` would replace the prompt and instruments differently. Pi's `buildSystemPrompt` test confirmed base prompt content is preserved and the addendum is added separately.

# Chained PR templates, checklist field, nested overview and commit description guard

Feature: `chained-pr-templates`. Branch `feat/chained-pr-templates`, base `main` (`d83a1f3`).

## Specs

- **S1 — The skill ships one generic base PR template (at `skills/chained-pr/assets/PULL_REQUEST_TEMPLATE.md`) with only four sections, and the tool appends every generated section.** The skill's template stays generic: `## Linked Issue`, `## What and why`, `## How it was tested`, `## Checklist` (a generic transversal checklist, adaptable per project), each section with its guidance text like the user's example. Chain Context, Chain Overview and the other generated blocks are not part of the template; `chained_pr` adds them. User: "La template base de la skill tendra solo secicones # Linked Issue, ## What and why, ## How it was tested y ## Checklist (aqui arma uno base generico como que si hizo ci, fmt, o cosas de security, uno transversal adapatable por proyecto), las otras secciones como chain context no salen en la template pues las agrega la tool, la template de la skill queda generica."; "en tamplete falto la decripcion de la seccion, como en el ejemplo que va en cada seccion"; "y en skills no la carpeta donde va la template es assets/ no templates/".
- **S2 — Repo PR template sections whose body has checkboxes are extracted and appended at the end of the final template; the tool only marks the checks accordingly.** When the repo template has no checklist sections (or there is no repo template), nothing is extracted and `chained_pr` exposes no `checks` field. User: "lo que hara sera buscar en la template del proyecto alguna seccion generrica como checklist, security u otra cuyo cuerpo tenga checkslist", "Ahi seria un copu paste de la seccion con checklist al final y la tool solo marca los checks acordes.", "Igual si no tiene todo esto se salta o sea, la tool no expone un campo checks. o si tiene template pero ninguna de checks lo mismo, no cuenta con checks." Parent decision (not objected): those repo sections replace the generic base Checklist instead of duplicating it.
- **S3 — `What and why` and `How it was tested` are dynamic per PR and come from each commit's description body.** User: "What and why y How it was tested sera los que son dinamicos que dependen y varian por cada pr"; example commit message given by user: `feat(auth): add session management` with body sections "What and why:" and "How it was tested:".
- **S4 — Linked Issue is an optional first section with only a `Closes #` reference, present only when the `issue` field was supplied and only on the main PR.** User: "## Linked Issue es una seccion opcional que va primero y solo tiene closes # y va en la primera del stack y solo si se ingreso el campo de issue." Parent decision (not objected): keep `Closes #N` on the main PR (last layer for `stacked-to-main`, tracker for `feature-branch-chain`) as the existing code does, so merging a lower layer cannot close the issue early.
- **S5 — Chain Context and Chain Overview are generated automatically per PR and vary by strategy; the overview is a nested tree that shows the chain.** For `stacked-to-main` the table has no Tracker PR row; the overview nests one level per layer. User: "chain context y chain overview ... seria igual de forma automatica segun la pr de cada cadena. Y varia segun estrategia igual si no es estratiga feacture tabla no tendria por ejemplo Tracker PR y la overview no emepzaria en main sino en trackaed." and "lo de chain overview me refereia que se veria como en la imagen, que se note la cadena" (image shows a nested `└──` tree: `main`, `#PR tracker (tracker, draft)`, indented layer lines `#PR title`, `📍` on the current PR).
- **S6 — Checklist answers are a `chained_pr` build field, not commit trailers; only passed items are marked, the rest stay unchecked; the checklist set is the repo's and the checklist sections appear only on the main PR of the chain.** User: "Lo otro que se me ocurrio es que los checklist no pase como guard del commit sino como campo al construir chained pr tools ... el pone solo los que debe marcar, lo que no puso quedan varios, si pasaron 2 pones esos 2 nomas", "y luego la cadena todas las pr se marcan ese cheklist igual, el checlit de cada repo seria igual en toda pr de la cadena", "check no en cada pr sino que solo en principal la draft de feacture o al ultima de main". Parent decision (not objected): `checks` is `{ item, note? }[]`; `note` fills items that end in `:` (e.g. "which and why:"); an unknown item fails before any mutation.
- **S7 — An always-active bash guard checks every commit's description for the `What and why` and `How it was tested` sections and its conventional-commit subject, and blocks the commit otherwise; `chained_pr` additionally validates every commit of the chain before publishing and errors asking to add the missing description.** User: "usaremos el description de un commit, para eso haremos un guard que al hacer un commit tool bash revise si tiene una descripcion y que tenga las secciones \"what an why\" y \"gow it was tedted\" sino la tiene bloquea el commit y le dice que todo commit debe tener esa secion", "este seria un guard siempre activo, para que no pase ningun commit sin esto", "el guard seria por tool bash por cada commit y tambien la tool de chained pr realiza una revision final de que todos los commits de la cadena a construir los tengan igual, asi si se salto uno o uno lo hizo humano sin eso la tool tira error y le pide que le agregue descripcion esa al commit.", "igual el guard, aprovechando que revisa que el commit tenga la descripcion con lo que necestiamos has que revise que siga formato conventional commits", "en el su Subject titulo del commti".
- **S8 — Skill candidate rule and single-pr option.** A chain candidate needs more than 2 commits that together exceed 400 changed lines; a single commit (even 1000 lines) or fewer than 400 total lines is a direct single PR with no question; a candidate gets asked among `stacked-to-main`, `feature-branch-chain` or `single-pr`. User: "otro punto que es mas a la skill cuando pregunte la estrategia, preguntar igual por single-pr. Al revisar el cambio revisa, si tiene mas de 2 commits y en total suman mas de 400 lineas es candidata a cadena si tiene 1 commit o tiene varios pero suman menos de 400 es single-pr directa, no pregunta. SI es candnitato a cadena pregunta si en main, feacture o single pr, aunque sea candidato da la opcion de hacerla single pr." and "es candidate si tiene mas 2 comiits que en conjutnos son mas de 400 lineas. Si son 1 solo commit aunque sea de 1000 es single pr, si son 3 commits pero son meos de 400 es single pr". Parent decisions (not objected): changed lines = authored additions + deletions from `git diff --numstat base...branch` excluding lockfiles; "mas de 2 commits" and "mas de 400" are strict.
- **S9 — Single-pr path: the agent builds the PR with the project's PR template only; if the project has none, it uses the skill's generic template.** No `chained_pr` call; plain `gh pr create --base <default>`. User: "Si es single-pr directa o la escogio el usario, la skill exige leer la template de la pr para arma la pr (usa solo esa) sino tiene usa la template de la skill." and "p sea sio es signle pr la pr la arma el agente con la template del proyecto, si el proyect ono tiene usa la template de la skill".
- **S10 — Template and checklist are detected at build time, not frozen at session start; `refresh` preserves the marked checklist state.** Parent decision (not objected), from user: "igual considerar posibles que la template cambie, como se arma dinamiacamente al iniciar la sesion la herramienta o al carga pi." `refresh` re-reads the marked items from the existing main PR body.
- **S11 — Without `gh stack` the new tool and skill never load or get exposed, `gentle-ai-chained-pr` is not disabled (and is restored to enabled if it was disabled), and Pi shows a startup warning recommending the installation command.** User: "igual la tool requiere gh stack, por lo que si no tiene gh stack la tool y skill nunca se exponen, osea no cargan y las skill de gentle-ai-chained-pr queda enabled si estaba false. para que siga con las chained pr pero use las normales"; "si no tiene gh stack como dije no carga la skill ni tool, y no desactiva la skill de gentle-ai-chained-pr (y si estaba desactiva la vuelve a enceder por si no esta gh stack porque lo elimino). pero si no tiene gh stack le dice igual al inicia pi un warning de no se detecto gh stack y no cargo tool ni skill chanid-pr se recomienda instalarlo con <comando instalacion>". Install command: `gh extension install github/gh-stack`.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T0 | Feature branch, feature document, Engram mirror, todo | — | inline | d83a1f3 branch |
| T1 | Template/body rendering: generic base template, repo checklist section extraction and merge, per-commit What and why / How it was tested, `checks` marking, nested Chain Overview, strategy-dependent Chain Context (no Tracker PR row in stacked-to-main), checklist/issue only on main PR | S1–S6 | worker | e10fd40 |
| T2 | `chained_pr` tool and publish/refresh wiring: optional `checks` input (validated early, error on unknown item; absent when repo has no checklist sections), pass repo template sections and commit bodies to renderers, refresh reads marked items from the existing main PR body | S2, S6, S10 | worker | 904ec81 |
| T3 | Commit description guard + chain validation: pure validator for `What and why` / `How it was tested` sections over commit message bodies; always-active bash guard on `git commit` (message from `-m`/`--message`/`-F`, `--amend`); `chained_pr` preflight validates every chain commit before any branch/push mutation and reports offending commits | S7 | worker | 2271bdf, 8cb323c |
| T4 | Skill docs and generic template file: generic template file under the skill, candidate threshold and single-pr option, single-pr template rule, chain checklist usage, commit description rule | S1, S3, S8, S9 | inline | 49bf4e3, b521f2f, 070b121 |
| T5 | `gh stack` availability gate: detect `gh stack` capability; when absent do not register/expose `chained_pr` tool or the chained-pr skill, do not hide `gentle-ai-chained-pr` (restore enabled) and warn at session start with the install command | S11 | worker | da6f1f4 |
| T6 | Full verification (tests, typecheck, lint), feature document evidence, log | S1–S11 | inline | 8b2d313 |
| T7 | Risk trailer guard: every commit message requires a `Risk: <value>` trailer alongside the description sections; guard and `chained_pr` preflight report missing Risk together with missing sections in one message | S12 | inline | 20fb9c2, dedfc0b, 151e6d3, 04567de |
| X1 | files panel: scope rows show only the worktree name, not ` · branch` | requested in session | inline | b323de6 |

## Log

- **L1** (user): "/home/jona/Descargas/PULL_REQUEST_TEMPLATE.md
lo que haremos sera una siempre nuestra template de pr, la cual junto con la template de cada repo detectaremos ciertas secciones clave que se sumaran, o sea, la template final sera la combinacion de ambas y en base a esa se arma de forma dinanmca los campos de la tool chanied_pr en session start. o sea cada proyecto pordira tener una tool de chained_pr distinta.

## Linked Issue es una seccion opcional que va primero y solo tiene closes # y va en la primera del stack y solo si se ingreso el campo de issue.

chain context y chain overview (debe tener ese margen la cadena de separacion, no linea recta, ademas en esa template pegue un ejemplo hay que hacerlo template ahi ajustarla), seria igual de forma automatica segun la pr de cada cadena. Y varia segun estrategia igual si no es estratiga feacture tabla no tendria por ejemplo Tracker PR y la overview no emepzaria en main sino en trackaed.

Checklist y Security no son parte de la template base son ejemplo que puse, la ultima parte sera la que saquemos de las pr template de cada proyecto, lo que hara sera buscar en la template del proyecto alguna seccion generrica como checklist, security u otra cuyo cuerpo tenga checkslist.

 What and why y  How it was tested sera los que son dinamicos que dependen y varian por cada pr, y para trabajar esto lo haremos en su paso previo.

feat(auth): add session management

What and why:
Add automatic session expiration to prevent users from
keeping invalid sessions active indefinitely.

- Implement refresh token rotation.
- Handle expired sessions gracefully.

How it was tested:
Tested on Linux (CachyOS), Node.js 24.

- npm test — passed (42 tests).
- npm run lint — passed.
- Manually verified session expiration and token renewal.
- One pre-existing integration failure remains unchanged.

usaremos el description de un commit, para eso haremos un guard que al hacer un commit tool bash revise si tiene una descripcion y que tenga las secciones \"what an why\" y \"gow it was tedted\" sino la tiene bloquea el commit y le dice que todo commit debe tener esa secion 

## What and why

<!-- What changes for the user, and why. Open as a Draft until the checklist is done (CONTRIBUTING.md). -->

## How it was tested

<!-- Commands, systems you tried it on (macOS, Windows, Linux), an isolated-copy smoke test (docs/development.md), screenshots for visual changes. -->

este seria un guard siempre activo, para que no pase ningun commit sin esto, y asi al armar la cadena usamos esa descripcion de cada commit para armar de forma dinamyca esos campos de la pr.

ahora lo unico variable seria los chhelist que para eso necesitamos 2 pasos, primero un lector de la pr de repo y reconocer estas secciones con checklist.

## Checklist

- [ ] `cargo fmt`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`
- [ ] One change per PR; refactors separate and marked `(no behavior change)`


## Security

Mark what this PR does; a maintainer reads those parts line by line (docs/security.md).

- [ ] Adds or bumps dependencies (`Cargo.toml` / `Cargo.lock`): which and why:
- [ ] Starts processes, opens network connections or downloads files
- [ ] Reads or writes files outside the app's data dir (configs, credentials, home)
- [ ] Touches CI (`.github/`), `build.rs`, `packaging/` or the self-updater
- [ ] Adds binary files (images, fonts, archives): where they come from:
- [ ] None of the above


como esas por ejemplo y en base a ello obtenedremos el checklsit que debe tener cada pr, y de forma dinamica se creara un nuevo guard para el commit, por ejemplo la checklist tenia de la template del repo tenia

## Checklist

- [ ] `cargo fmt`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`
- [ ] One change per PR; refactors separate and marked `(no behavior change)`

entonces ahora el guard del commit bloquea si el commit no tiene un trailers con los checkist que pide cada repo

Check: format | passed
Check: lint | passed
Check: test | passed

- [ ] Adds or bumps dependencies (Cargo.toml / Cargo.lock): which and why:
- [ ] Starts processes, opens network connections or downloads files
- [ ] Reads or writes files outside the app's data dir (configs, credentials, home)
- [ ] Touches CI (.github/), build.rs, packaging/ or the self-updater
- [ ] Adds binary files (images, fonts, archives): where they come from:
- [ ] None of the above

Security: dependencies | Added serde for serialization.
Security: process-network | Spawns the local gh CLI.
Security: external-files | Reads user configuration.
Security: ci-packaging | Updates build.rs.
Security: binary-assets | Adds icons from Lucide.

ahi hay que ver bien como trabajarlos, si poner el completo u abrebiacion pero como es muy variable habria que hacer un buen detector y se nos podrian pasar casos.

Lo otro que se me ocurrio es que los checklist no pase como guard del commit sino como campo al construir chained pr tools, que los obtiene y arma el campo nose checlist que es obligatorio y adentro sale la cadena

Security: dependencies | Added serde for serialization.
Security: process-network | Spawns the local gh CLI.
Security: external-files | Reads user configuration.
Security: ci-packaging | Updates build.rs.
Security: binary-assets | Adds icons from Lucide.

de todos los cheklist del repo (aqui da igual separar por seccion seria el check el que importa) y con eso el pone solo los que debe marcar, lo que no puso quedan varsios, si pasaron 2 pones esos 2 nomas, ahi igual podrian en la tool venir ese lista y el poner numero u valor de listado nomas que paso en vez de todo ese texto, diria que este enfoque es mejor. Y luego la cadena todas las pr se marcan ese cheklist igual, el checlit de cada repo seria igual en toda pr de la cadena.

asi usamos nuestra template base siempre agrengado cosas variables exclusivas de cada repo que normalement son los checkilis que seria la seccion con suy checks que irian siempre al final de la template..

que te parece ese nuevo enfoque?"
- **L2** (user): "b) \"Mismo checklist en toda la cadena\": ítems iguales, respuestas por PR. ... el tema que hacerlo por pr agregaria mucha dificultad, si fuera por pr ahi seria mejor como what an why que fuera por commit, no al final donde tedria que revisar todo y reamear una por una. Asi que si es por pr seria lo de exigir y usar trailers en commits solo agregando los passed. Si el checklsit representa la cadena podriamos hasta mejor dejarlo sono na la pr principal de cada cadena par ano confundir con las otras como si tambien correspondiera ese checkilsit, podria ser mejor ese segun, que check no en cada pr sino que solo en principal la draft de feacture o al ultima de main.

igual considerar posibles que la template cambie, como se arma dinamiacamente al iniciar la sesion la herramienta o al carga pi. Igual si no tiene todo esto se salta o sea, la tool no expone un campo checks. o si tiene template pero ninguna de checks lo mismo, no cuenta con checks. Ahi seria un copu paste de la seccion con checklist al final y la tool solo marca los checks acordes.

el guard seria por tool bash por cada commit y tambien la tool de chained pr realiza una revision final de que todos los commits de la cadena a construir los tengan igual, asi si se salto uno o uno lo hizo humano sin eso la tool tira error y le pide que le agregue descripcion esa al commit.

[Image#3] lo de chain overview me refereia que se veria como en la imagen, que se note la cadena"
- **L3** (user): "otro punto que es mas a la skill cuando pregunte la estrategia, preguntar igual por single-pr. Al revisar el cambio revisa, si tiene mas de 2 commits y en total suman mas de 400 lineas es candidata a cadena si tiene 1 commit o tiene varios pero suman menos de 400 es single-pr directa, no pregunta. SI es candnitato a cadena pregunta si en main, feacture o single pr, aunque sea candidato da la opcion de hacerla single pr. Si es single-pr directa o la escogio el usario, la skill exige leer la template de la pr para arma la pr (usa solo esa) sino tiene usa la template de la skill. La template base de la skill tendra solo secicones # Linked Issue,  ## What and why, ## How it was tested y ## Checklist (aqui arma uno base generico como que si hizo ci, fmt, o cosas de security, uno transversal adapatable por proyecto), las otras secciones como chain context no salen en la template pues las agrega la tool, la template de la skill queda generica."
- **L4** (user): "p sea sio es signle pr la pr la arma el agente con la template del proyecto, si el proyect ono tiene usa la template de la skill"
- **L5** (user): "es candidate si tiene mas 2 comiits que en conjutnos son mas de 400 lineas. Si son 1 solo commit aunque sea de 1000 es single pr, si son 3 commits pero son meos de 400 es single pr"
- **L6** (user): "ya con todo el diseno aclarado, comiuenza a implementar los cambios"
- **L7** (parent decisions, not objected by user): repo checklist sections replace the generic base Checklist; `##` heading level; candidate means strictly more than 2 commits and strictly more than 400 authored changed lines (additions+deletions, lockfiles excluded); single-pr checklist answered by the agent from what it actually ran; `checks` shape `{ item: string; note?: string }[]` matching the extracted item text and failing on unknown items before any mutation; refresh reads marked items from the existing main PR body.
- **L8** (user): "igual la tool requiere gh stack, por lo que si no tiene gh stack la tool y skill nunca se exponen, osea no cargan y las skill de gentle-ai-chained-pr queda enabled si estaba false. para que siga con las chained pr pero use las normales"
- **L9** (parent implementation contract for T1/T2/T4):
  - Base generic template sections (skill file `skills/chained-pr/templates/PULL_REQUEST_TEMPLATE.md` mirrors the same text without HTML comments):
    `## Linked Issue` / blank / `Closes #`; `## What and why`; `## How it was tested`; `## Checklist` with generic items: `- [ ] CI passes (tests, lint, typecheck)`, `- [ ] Formatting checked`, `- [ ] No secrets or credentials added`, `- [ ] Behavior changes covered by tests`, `- [ ] No unrelated changes outside the requested scope`.
  - `lib/chained-pr/description.ts` (owned by T1): parse a commit message body into `{ whatAndWhy: string | null, howItWasTested: string | null }`; recognized section lines are optional `#` heading prefix (1-6), optional `**`, case-insensitive `What and why` / `How it was tested`, optional trailing `:`; section content runs until the next recognized heading or markdown heading. Export `missingDescriptionSections(body): string[]` returning names in order `What and why`, `How it was tested` when missing or with empty content.
  - `lib/chained-pr/commits.ts`: `RawCommitInput`/`ParsedCommit` gain `body` (default `""`); `Layer` keeps `commit`; preflight reads `git log ... --format=%H%x1f%s%x1f%b` and fills `body`.
  - `body.ts` exports: `CheckInput = { item: string; note?: string }`; `extractChecklistSections(template)` (markdown headings 1-6 outside fenced code; section qualifies when body has a task-list item `^\s*[-*+]\s+\[[ xX]\]\s+\S`; skip sections titled `Linked Issue`, `What and why`, `How it was tested`); `renderChecklistSections(sections, checks)` (marked items `- [x]`; note appended after the item text: item ending in `:` gets ` ${note}`, other item gets ` — ${note}`; unknown item throws with the available item texts; unchecked items untouched); `markedChecksFromBody(sections, body)` (reads `- [x]` lines from an existing PR body and returns `CheckInput[]` matching item prefixes, note = remainder); `checklistItemTexts(sections)`.
  - `renderLayerBody` final composition per layer: `## Linked Issue` + `Closes #N` only on the main PR when issueNumber provided; `## What and why` and `## How it was tested` from that layer's `commit.body` (placeholder `_Not provided in the commit description._` when absent in pure rendering); checklist sections only on the main PR: repo checklist sections marked (or generic base Checklist all unchecked when repo template has none); other layers omit Linked Issue and all checklist sections; then generated block (`<!-- chained-pr:generated -->` + Chain Context, Chain Overview, This layer, Scope, Review notes). `renderTrackerBody` (main PR of feature-branch-chain): Linked Issue when issue present, What and why / How it was tested aggregated from all layer commit bodies, checklist sections marked or generic, then generated tracker block.
  - Chain Context rows: stacked-to-main `Chain | Main PR | Position | Base | Depends on | Follow-up | Review budget | Starts at | Ends with`; feature-branch-chain uses `Tracker PR` in place of `Main PR` (tracker body keeps its own rows with `Tracker PR` label).
  - Nested Chain Overview in a ```text fenced block: root line = chain base branch (`main` or `base` override), then one indent level (4 spaces) per child; tracker line `#N <trackerBranch> (tracker, draft)` under root for feature chains; layer lines `#N <layer.description>`; every line starts with `└── ` at its indent except the current PR line which starts with `📍 `.
  - `chained_pr` `checks` parameter: array of `{ item: string, note?: string }`; only allowed for build when the repo PR template has checklist sections (otherwise preflight fails naming the reason before any mutation); unknown item fails preflight listing available items; refresh takes no `checks` (reads marked items from the existing main PR body).
  - T4 skill file `skills/chained-pr/templates/PULL_REQUEST_TEMPLATE.md` has exactly the S1 four sections; `SKILL.md` updated for S8/S9 and points single-pr at the repo template (same candidate order as `PR_TEMPLATE_CANDIDATES`) with the skill template fallback, and documents the candidate rule, the three-way question, the chain build passing `checks`, and the commit description requirement.
- **L10** (user): "igual el guard, aprovechando que revisa que el commit tenga la descripcion con lo que necestiamos has que revise que siga formato conventional commits" and "en el su Subject titulo del commti" — guard now validates the commit subject against the conventional-commit regex and reports the expected format (commit 8cb323c).
- **L11** (user): "si no tiene gh stack como dije no carga la skill ni tool, y no desactiva la skill de gentle-ai-chained-pr (y si estaba desactiva la vuelve a enceder por si no esta gh stack porque lo elimino). pero si no tiene gh stack le dice igual al inicia pi un warning de no se detecto gh stack y no cargo tool ni skill chanid-pr se recomienda instalarlo con <comando instalacion>" — `session_start` warning added (`GH_STACK_MISSING_WARNING`) with `gh extension install github/gh-stack`, skipped in child sessions.
- **L12** (evidence, T6): commits on `feat/chained-pr-templates`: 49bf4e3 (S8/S9 skill docs + template), e10fd40 (T1 renderer), 904ec81 (T2 tool/publish/refresh), 2271bdf (T3 guard + preflight validation), 8cb323c (conventional subject in guard), b323de6 (files panel worktree label), b521f2f (template section guidance), 070b121 (template moved to assets/), da6f1f4 (T5 gh stack gate + warning), a60c8c7 (test formatting), plus this docs commit. `npm test`: 168 files / 1894 tests passed, exit 0; `npm run typecheck` exit 0; `npm run lint` exit 0 (107 pre-existing warnings/info only); `npx biome check` on all 27 changed files exit 0. Oversized slices not split (each is one cohesive work unit): T1 ~1071 lines, T2 ~584 lines, T3 ~1172 lines. Follow-up defects reported during the session but intentionally outside this branch: (1) `candidate_changes` pending report does not name the safe-point blocker; (2) completion arriving mid-turn may omit the `[pi-workspaces.integration]` block. No chain smoke test was published from this branch; publish/refresh covered by fake-runner tests.
- **L13** (Risk classification, recorded after the fact on user challenge): T5 changes shared skill-pipeline code consumed by other skills (`extensions/pi-workspaces.ts` before_agent_start hidden-skill flow, `lib/skills/hidden-skills.ts`) → **Risk: item 3**; independent `gentle-ai-verify` launched at candidate commit `da6f1f4` (task mxv5ms8z-6-zdc7, running). T1/T2/T3/T4/X1 → Risk: none (new modules/own tool surface, docs, files-panel label). The earlier closing report omitted this Risk line; fixed here and in the follow-up report.
- **L14** (T5 verification outcome): first independent verify at `da6f1f4` returned two blockers (chained-pr still advertised with `piWorkspaces.enabled=false`; startup warning repeated on `/new`/`/resume`). Fixed in `dbe33ed` (early hidden-skill clone in `extensions/pi-workspaces.ts`, one-warning flag in `extensions/chained-pr.ts`, regression tests). Limited re-verify at `dbe33ed` returned both blockers resolved, no regression (55 focused + 6 probe cases, typecheck 0). **S11 met**.
- **L15** (user): "diria que agreguemos otro guard para commits y es que exijamos ponerle a cada commit un Trailers con el Risk, como Risk: medium. Asi si se llego a saltar el pensamiento lo forzamos a pensarlo si tien risk y ahi siguiendo sus reglas vera si requiere verificar o si es bajo hace nomas el commit. igual esto igual que skill nno bloquear secuales, si un commit no tiene la descripcion que establecimos y ademas no tiene ese trailers con el risk sale junto ambos errores" → **S12** added, reopens guard/preflight work as T7.
- **S12 — Every commit carries a `Risk:` trailer in addition to the conventional subject and description sections; missing Risk and missing description are reported together in one blocking message.** Trailer is read from the commit message's trailing trailer block (`Risk: <non-empty value>`, e.g. `Risk: none` or `Risk: medium`). The bash commit guard and `chained_pr` preflight both enforce it; a commit missing description sections and the Risk trailer gets one response naming both violations. User: L15.

- **L16** (evidence, T7 + advisories): independent verify at c7038ff returned S7/S12 blockers (trailer parser accepted prose/missing blank line; native `--trailer` blocked; `--amend --no-edit` bypassed; empty section filled by Risk trailer; SKILL qualifiers dropped). Fixed in dedfc0b + 151e6d3 (git-compatible trailer block parser, --trailer parsing, amend validates HEAD message via git log -1 %B, section parser stops at trailer block, SKILL qualifiers restored). Limited re-verify at 151e6d3: all five blockers resolved, S7/S12 met (baseline dbe33ed failed the new regressions). Advisories fixed in 04567de (guard header comment; SKILL per-layer wording, 3994 bytes). Final branch verification: npm test 168 files / 1907 tests passed exit 0; typecheck 0; lint 0 (107 warnings/info only).

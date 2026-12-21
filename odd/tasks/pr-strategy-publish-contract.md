# pr-strategy publish contract

The pr-strategy skill stops teaching commits or the PR template (the tool owns the template, the
commit guard owns commits) and `pr_publish` publishes branches as they are.

## Specs

- **S1** — user, verbatim: "ya eso esta mal, no usamos la template, no tiene sentido que la skill pida leerla. La tool ya tiene su esquema y lo explica la skill los campos a completa y como (o deberia)."
- **S2** — user, verbatim: "como te digo no en este punto ya esta todo hecho, por preflight como que revise template (eta mal tool la tiene integrada) o que revise commits esta mal ni se deberia mencionar (guards se encargan o deberia encargarse de que todos los commits lleguen bien)"
- **S3** — user, verbatim: "si tuviste que reescribir commits que habias hecho entonces hay otro defecto, ya sea en la skill o guards de commits, pero los commits son trabajo de la pr en este punto ni se deberian nombrar en la skill, ya estan hecho y se dejan asi (no nombra, no me pongas como lo de doc de esto \"no\"), ahi el guard de commits es el encargado que se hagan bien para que lleguen bien al punto de la pr."
- **S4** — user, verbatim: "tmabien revisa skill y referencias, si sigue lo de docs, skill-diet y dkill improver, os sea, esta precisa para llm y bien en uso de tokens"

## Tasks

- T1 | S1, S3, S4 | inline | done — 8109846, 269c88c (skill 3,088 bytes + references, asset removed, skill tests)
- T2 | S1, S2, S3 | inline | done — edf5ae2 (single-pr any commit count, checklist refusal lists exact items, candidacy/commit facts in tool description, no squash wording, wrapped prose reflow)
- T3 | S3 | inline | done — 27e2c18 (commit guard accepts `-F -` quoted heredoc and rejects hard-wrapped prose paragraphs)
- T4 | S1-S4 | inline | done — edf5ae2, 27e2c18, 8109846, 269c88c (tests, docs, checks green)

## Log

- **L1** (user): "ya eso esta mal, no usamos la template, no tiene sentido que la skill pida leerla. La tool ya tiene su esquema y lo explica la skill los campos a completa y como (o deberia)."
- **L2** (user): "si tuviste que reescribir commits que habias hecho entonces hay otro defecto, ya sea en la skill o guards de commits, pero los commits son trabajo de la pr en este punto ni se deberian nombrar en la skill, ya estan hecho y se dejan asi (no nombra, no me pongas como lo de doc de esto \"no\"), ahi el guard de commits es el encargado que se hagan bien para que lleguen bien al punto de la pr."
- **L3** (user): "tmabien revisa skill y referencias, si sigue lo de docs, skill-diet y dkill improver, os sea, esta precisa para llm y bien en uso de tokens"
- **L4** (user): "como te digo no en este punto ya esta todo hecho, por preflight como que revise template (eta mal tool la tiene integrada) o que revise commits esta mal ni se deberia mencionar (guards se encargan o deberia encargarse de que todos los commits lleguen bien)"
- **L5** (user): "dejaste bien la skill? no veo el como saber cual es cuando es candidate a cadena? no me la rompas, te pedi optoimozarla y corregir detalles nomas, no me la rompas de modo que ya no funcione" and "otro defecto y es el indentador creo o que en los commites el tamano es diferente ... el que la arma deberia usar todo el cuepo/largo de la pr, no poner como esos saltos de lineas. Revisa igual los commits, quizas en los commits se puso /n o algo asi, aun asi el que hace la pr debe tenerlo en cuenta y guards commits".
- **L6** (decisions): candidate rule restored in Decision Gates (`> 2 commits` AND `> 400` authored changed lines, lockfile excluded); all commit/candidacy facts live in the tool description as well. Layer/stacked PR bodies reflow soft-wrapped commit paragraphs (`reflowParagraphs`), body args reflow too, and the commit guard rejects hard-wrapped prose sections. `pr_publish` single-pr publishes any commit count without rewriting.
- **L7** (evidence): commits edf5ae2 (publish contract + reflow), 27e2c18 (guard heredoc + wrapped prose), 8109846 (skill/references rewrite, asset removed), 269c88c (skill tests). Checks: focused 13 files / 279 passed, full suite 209 files / 2668 passed, typecheck clean, biome check exit 0. Slice boundary: 4 commits on `feat/pr-strategy-contract`, 872 authored changed lines; no push/PR/merge yet.

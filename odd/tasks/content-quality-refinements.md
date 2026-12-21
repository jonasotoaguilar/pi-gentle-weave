# Refine the Content Quality inline-comment component

Feature: `content-quality-refinements`. Branch `feat/content-quality-refinements`, base `main` (`8867d91`).

## Specs

- **S1** — Remove the dead `contentQuality.terminology` configuration key (profile, layer merge, docs, tests) instead of implementing an undocumented rule for it. User: "los demas puntos me parecen, implementa su fixes" (accepted comparison point 1: "`terminology` está muerto: se declara en config y ninguna regla lo consume. O se implementa una regla de consistencia terminológica o se borra").
- **S2** — Comment edits made by `edit`/`write` nested inside codemode scripts get the same Content Quality feedback as direct calls; stale code comments and docs claiming codemode blindness are corrected, and the remaining `bash`-mediated write limitation stays documented. User: "los demas puntos me parecen, implementa su fixes" (accepted point 2: "Ciegos a codemode: ediciones de comentarios hechas dentro de scripts codemode no disparan feedback").
- **S3** — Add the cheap lexical checks: future-intent placeholder comments (`CQ-COM-010`), check-silencing directives without a stated reason (`CQ-COM-011`), and change narration with identifier arrows (`a -> b`) folded into `CQ-COM-005`; keep the skill catalog-parity list and docs in sync. User: "los demas puntos me parecen, implementa su fixes" (accepted point 4: "Reglas faltantes baratas (todas lexicales): placeholder de intención futura, eslint-disable sin motivo, y narración con flecha a->b si COM-005 no la cubre").
- **S4** — Mask shell/PHP/Perl/Ruby heredoc bodies and Rust zero-hash raw strings (`r"..."`) in the lexer so comment tokens inside them never become items; correct the stale C++ raw-string note. User: same (accepted point 5: "Masado de literales en el lexer: alcanza con suprimir strings/heredocs/raw strings para bajar falsos positivos de COM-001/002").
- **S5** — Add an optional `base` git ref to `comments_audit`: audit only files changed relative to `base` and evaluate the hunk-only rules (`CQ-COM-008`, `CQ-DST-001`) from the diff, stamping the base in report and summary. User: same (accepted point 6: "Audit con modo diff: permitir base ... para revisar solo lo cambiado").
- **S6** — Keep `CQ-COM-003`'s unconditional TODO/FIXME/XXX/HACK prohibition; no owner/issue exception. User: "3 TODO con dueño en vez de prohibición ciega: permitir TODO(owner) o TODO(#issue) y seguir marcando el resto — alinea con no-slop/Clean Code sin perder la regla. eso nos basamos en un estudio, no recuerdas? por eso lo prohibimos."

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Remove dead `terminology` config from profile, config layer merge, docs and tests | S1 | inline | pending |
| T2 | Prove nested codemode edit feedback with a test; correct stale codemode-blind comments/docs | S2 | inline | pending |
| T3 | Add CQ-COM-010 placeholder rule, CQ-COM-011 suppressed-check rule, arrow narration in CQ-COM-005; fixtures, skill parity, docs | S3 | inline | pending |
| T4 | Lexer heredoc masking (shell/PHP/Perl/Ruby) and Rust `r"..."` zero-hash raw strings; C++ doc fix; tests | S4 | inline | pending |
| T5 | `comments_audit` `base` diff mode: changed files + hunks, hunk-only rules evaluated, report/summary stamp; docs/tests | S5 | inline | pending |
| T6 | Full verification (typecheck, lint, focused and full test suite) and task evidence | S1-S6 | inline | pending |

## Log

- **L1** (user): "podrias revisar nuestro componente de calidad de comentarios inline y comparar contra otros que estaban en ~/dev/upstream aparte de investigar web con contextt7 y demas haber si hay algo que nos falta"
- **L2** (user): "solo dame comparacion, quizas el nuestro ya es mejor, algo puede cambiar, afinar"
- **L3** (user): "3 TODO con dueño en vez de prohibición ciega: permitir TODO(owner) o TODO(#issue) y seguir marcando el resto — alinea con no-slop/Clean Code sin perder la regla. eso nos basamos en un estudio, no recuerdas? por eso lo prohibimos.\n\nlos demas puntos me parecen, implementa su fixes"

# pi-workspaces — build the extension specified in PRD.md

Build the whole product described in `PRD.md` (revision 7) as a Pi extension, in one pull request.
Spec source of truth: `PRD.md`; this file tracks tasks and the user's own words.

## Specs

- S1: "construye todo el proyecto" — implement every milestone of `PRD.md` section 14, honoring its invariants and acceptance gates (section 13).
- S2: "usa single pr nomas" — all work lands in one pull request on one branch; no chain.
- S3: a local-only research reference is not versioned and must never be mentioned (nor its contents, nor other plugins') in any versioned file; the ignore rule already covers it.
- S4: "para realse npm es con oicd por lo que no sacaremos nada hasta que lo configure y pida" — never tag, publish or release until the user asks.
- S5: "y demas, como templates de issue y pr, docs, etc" — keep templates, docs, CI and release automation complete and current.
- S6: PRD section 11 block texts (orchestrator, worker, verify) are used verbatim as the stable prompt blocks.
- S7: Core is Pi-independent TypeScript (Node >= 22.19, `node:sqlite`, git CLI); Pi integration lives behind `src/pi/`. Artifacts in English.
- S8: Every task ships tests; no capability is claimed in docs unless a test covers it (`docs/compatibility.md` records limits honestly).

## Tasks

| ID | Specs | Work | Route | Status |
|---|---|---|---|---|
| T0 | S1 | Domain types, ids, config shape (`src/core/types.ts`) | inline | done: b43ef9e |
| T1 | S1,S7 | Git layer: runner, repo identity, worktree list `-z`, snapshot, changeset, three-way merge | worker | done: 4f1d2bc |
| T2 | S1,S7 | SQLite registry, journal, cross-process locks, leases with fencing | worker | done: dde7e4c + bd64551 |
| T3 | S1,S7 | Pure helpers: ODD parser/progress, naming/slug, layout paths, prompt blocks, role classifier | worker | done: 4f1d2bc |
| T4 | S1 | Workspace lifecycle: create, discover/adopt, recover, suspend, archive/remove, relocate | worker | done: c2a83ef |
| T5 | S1 | Reconciliation engine: journal, safe point, recovery, conflicts | worker | done: 96bb230 + e4567c2 |
| T6 | S1 | Provisioning, dependency reuse, hooks runner with trust, code-index adapter | worker | done: b91450a |
| T7 | S1 | Session routing, ODD binding, one-time session identity, scoped cleanup | worker | done: 98bef54 |
| T8 | S1 | Pi integration: guard, commands, events, launcher CLI | inline/worker | done: f6141b1 |
| T9 | S1 | Gentle Shell adapter: tool_call interception, correlation, notifications | worker | done: f686389 |
| T10 | S1 | `/workspace` TUI manager | worker | done: edb6f55 |
| T11 | S1,S8 | Diagnostics, observability, benchmark harness, fixture matrix, docs | worker | done: 16b09e3 |
| T12 | S1,S5 | Final verification, docs sync, PR | inline | done: b2d633b |

## Log

- L1: "bien, comenzemos con el desarrollo de este proyecto ... ve la @PRD.md y comienza a implementarlo"
- L2: "igual primero hay que configurar el proyecto, los workflow de git y release, aunque para realse npm es con oicd por lo que no sacaremos nada hasta que lo configure y pida" — done (commits 90fede1..cbf8e21).
- L3: "y demas, como templates de issue y pr, docs, etc" — done.
- L4: "continua, construye todo el proyecto"
- L5: "usa single pr nomas"
- L6: "continua, construye todo el proyecto" — every milestone implemented with tests; 577 tests across 62 files at b2d633b.
- L7: "usa single pr nomas" — one pull request for the whole feature; the branch carries 20 work-unit commits.
- L8: independent verification of T2 (locks/leases) and T5 (reconciliation) found 9 defects; both fixed in bd64551 and e4567c2 with the verifiers' reproductions as regression tests.
- Log — verification evidence: `npm run lint`, `npm run typecheck`, `npm test` (577 passed), `npm pack --dry-run`, `actionlint`, `shellcheck scripts/*`, `npm run bench` all exit 0. No tag, no publish, no release: npm publication stays blocked until the user configures the trusted publisher and asks for it.
- Log — commit slice boundary: the feature is far past the ~400-line review slice, so it lands as one PR by explicit user request with the work-unit commits preserved for review in order.

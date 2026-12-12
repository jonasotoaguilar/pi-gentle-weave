# prd-gaps — close the documented PRD coverage gaps

Second phase after PR #1 (merged at 796670c). Source of truth: `PRD.md` plus the
"Not covered yet" table in `docs/testing.md`.

## Specs

- S1: "pues mergea y continuas" — continue working after the merge until the documented gaps that can be closed deterministically are closed.
- S2: every new behavior ships with tests; every documented capability must exist in code and be covered by a test.
- S3: no local-only research reference, and no other plugin's content, is named in any versioned file.
- S4: nothing is tagged or published; release remains the user's decision.
- S5: `docs/testing.md` must stay honest: it lists what is covered and what is not, and it is updated as gaps close.

## Tasks

| ID | Specs | Work | Route | Status |
|---|---|---|---|---|
| G1 | S2 | Test the `piWorkspaces` settings resolution (`src/pi/config.ts`) | worker | todo |
| G2 | S2 | Secret-leak guard tests: fixture repos, hook logs, diagnostics output, changesets | worker | todo |
| G3 | S2 | Honor or remove the inert flags: implement `debug` and `relocation.deferred`, drop or implement `naming.renameBranchOnIdentify` | worker | todo |
| G4 | S2 | Restore flow for an archived provisional workspace back to active, with session associations preserved | worker | todo |
| G5 | S2 | Session discovery from Pi's session storage, non-destructive import with collision detection | worker | todo |
| G6 | S5 | Update `docs/testing.md`, `docs/configuration.md`, `docs/architecture.md`, README | inline | todo |
| G7 | S1 | Full verification and a second PR | inline | todo |

## Log

- L1: "pues mergea y continuas, porque te paras, o ya quedo la implementacion lista? todo el plan/prd"

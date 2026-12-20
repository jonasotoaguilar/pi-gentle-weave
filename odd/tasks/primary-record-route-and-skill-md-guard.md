# Primary-checkout guard bypass via the delegation-parent record, and skill read guard limited to markdown

## Specs

- **S1** — A write-family call (`write`, `edit`) or a detected bash write whose target is inside the primary checkout on its principal branch is refused by the primary-checkout write guard, even when the registry holds the delegation-parent workspace record `primary:<repositoryId>` pointing at the primary checkout path. User: "[Image#1] porque le dejo escribir en main? que paso con el guard? lo dejo sucio"
- **S2** — The skill bash-read guard and the `read` offset/limit stripping apply only to markdown skill files: the skill's `SKILL.md`, a standalone `.md` skill, and `.md` documents inside a folder skill (references/docs). A non-markdown file inside the skill folder (a script, a JSON/text asset) is not a skill-read file: bash may run it and `read` keeps its `offset`/`limit`. User: "[Image#2] tambien el detector de skills esta mal, era solo para .md tipo docs/refs y template de la skill que exigiera read, aqui por ejemplo bloqueo un script"

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | ODD write route and ODD owner lookup never adopt the primary checkout's own `primary:<repoId>` record (`lib/odd-route.ts` locatePath/routeBashFromMissing, `lib/session/bind.ts` findOddOwner) + tests | S1 | inline | 1a20c90, d6a1333 |
| T2 | Skill file ownership limited to markdown documents (`lib/skills/skill-files.ts`) + tests + docs | S2 | inline | d6e70c1, 422ce04 |

## Log

- **L1** (user): "[Image#1] porque le dejo escribir en main? que paso con el guard? lo dejo sucio"
- **L2** (user): "[Image#2] tambien el detector de skills esta mal, era solo para .md tipo docs/refs y template de la skill que exigiera read, aqui por ejemplo bloqueo un script"
- **L3** (evidence): session `01a294d9-abbb-746a-84e9-9aed3971a1df` (cwd `/home/jona/dev/projects/pi-workspaces`, branch `main`) wrote `docs/research/content-quality-proposal.md` and edited `docs/README.md`; both tool calls returned success. `git status` shows ` M docs/README.md`; `docs/research/` is gitignored. Registry holds lease `primary:a488c3fd-76b6-42ff-8592-a684e5fc58db` owned by that session, `acquired_at` equal to the write timestamp; the same id exists in `workspaces` (kind `root`, provenance `external`, `creation_state` `created`, path = the primary checkout), created as a delegation parent (`lib/delegation.ts` `ensurePrimaryParent`).
- **L4** (evidence): root cause S1 — `locatePath`/`isManagedRoot` in `lib/odd-route.ts` treats that record as a managed root workspace, so `routeFromPrimary` answers `handled` (`kind: "enter"`) and `extensions/pi-workspaces.ts` skips the write guard for that call. Root cause S2 — `ownerOfCanonical` in `lib/skills/skill-files.ts` claims every file under a folder skill (`targetInside(scope.dir, canonical)`), so `skills/architecture-docs/scripts/docs-check.mjs` was blocked as a bash skill read.
- **L5** (evidence): guarded revert of `docs/README.md` in the primary checkout from this session was refused (`Blocked: the primary checkout has 'main' checked out...`), confirming the guard itself is active for a primary binding while the route hijack is what let the earlier write pass.
- **L6** (evidence): RED first in the worktree: `tests/pi/odd-route.test.ts` (extension `write` while `primary:<repoId>` exists not blocked) and `tests/core/skills/skill-files.test.ts` + `tests/pi/skill-hooks.test.ts` (script/assets claimed as skill files) — 4 failures. GREEN after `locatePath`/`routeBashFromMissing` skip the primary-checkout record and `ownerOfCanonical` accepts only `.md`. Focused files 46 passed; `npm run lint` (0 errors), `npm run typecheck`, `npm test` 168 files / 2000 tests passed. Commits `1a20c90` (T1) and `d6e70c1` (T2).
- **L7** (verifier pass 1): S2 met. S1 unmet — a `primary:<repoId>` record carrying historical ODD ownership (`primaryOdd`/`activeOdd`) was still selected by `findOddOwner`, so an `edit odd/tasks/existing.md` was redirected into the primary checkout and the guard was skipped; verified reachable from `origin/main` state. Also reported `tests/pi/skills-command.test.ts:341` failing on the baseline too (not a regression).
- **L8** (evidence): T1 reopened. RED on the new regression test (edit redirected to `<primary>/odd/tasks/existing.md`), GREEN after `findOddOwner` skips a candidate whose canonical path is `repository.primaryPath` (`lib/session/bind.ts`), covering `lib/odd-route.ts` x3 and `createOrReuseLocked`. Also pinned the S2 asset case with a spaced JSON filename. Commit `d6a1333`; `npm run lint` (0 errors), `npm run typecheck`, `npm test` 168 files / 2002 tests passed.

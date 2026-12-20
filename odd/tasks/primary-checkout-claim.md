# Primary-checkout write claim across sessions, automatic return to main, and panel distinction

Feature branch `feat/primary-checkout-claim`; ODD workflow, inline implementation in this worktree.

## Specs

- **S1** — Only one primary-checkout session may write or move branches in the primary checkout of a repository. The first session that attempts an edit/write in the primary checkout claims it atomically across processes; a session whose write lands on the principal branch still receives the existing refusal offering a worktree or a branch switch, while any other session receives a worktree-only refusal. User: "si hay mas de una sesion en checkout principal running ... ahi solo una tiene el derecho o reclama cheeckout principal para escribir, supongo que seria la primera running que edit/write en checkout principal (ahi le salta el bloqueo que cree worktree o rama) ahi si creo worktree lo libera el checkout principal pues no trabajar ahi, pero si creo rama y movio checkout entonces sigue reclamando, trabajara ahi. Y si otra sesion intenta lo mismo el bloqueo ya no le dice crear worktree o rama, sino solo crea worktree, en ese escenario seria la unica opcion para evitar choques"
- **S2** — Claim lifecycle: a claim is held while its owner session is alive; moving to a worktree/ODD or leaving the primary checkout releases it; creating or switching a branch in the primary checkout keeps it; switching branches in the primary checkout by a non-owner is blocked with the worktree-only refusal. User: "pero que pasa si hay otro trabajando en main, que pasa si 2 sesiones intentan trabajr en checkout principal sin ODD el cambio e intentan mover rama o ya lo hicieron. Es algo a considerar para no pisarse tambien cuando usan el checkout principal"
- **S3** — When the claiming session ends or leaves the primary checkout, the primary checkout returns automatically to the principal branch with a normal `git switch`; if the switch is rejected because of uncommitted changes or a conflict, the branch stays and the user is notified. User: "ademas de que al terminar deben volver autromaticamnete el chekcout principal a main." Decision: "Intentar switch normal; si falla, dejar rama y avisar" and "Al cerrar sesión dueña y al salir del checkout".
- **S4** — Resuming a session after the human manually returned the primary checkout to the principal branch does not keep a stale claim, and a claim whose owner process is gone is reclaimed by the next claiming session. User: "igual hay que considerar cuando reanudar, que pasa si yo manual la devolvi a main y reanudo?"
- **S5** — The workspace panel distinguishes primary-checkout sessions that are only exploring from one that has started implementing (holds the claim / switched the primary checkout branch), and shows which session owns the primary checkout. User: "si esta en checkout principal hay que distiguir si solo eta explorado de momento o comenzo a implementar (creo o cambio rama en checkout principal) ahi deberiamos redirigir oblogaroiamente a que cree un worktree."

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Registry v6 `primary_claims` table, atomic claim/release/store module and migrations | S1, S2, S4 | inline | 4eff641 |
| T2 | Guard + extension: claim on primary writes/branch switches, worktree-only refusal for non-owner, release on worktree routing | S1, S2 | inline | e44b6d3 |
| T3 | Lifecycle: automatic return to main on session close/leave with dirty-tree fallback notice, stale-claim reconciliation on resume/manual return | S3, S4 | inline | |
| T4 | Workspace panel: distinguish exploring vs implementing primary sessions and show claim owner | S5 | inline | |
| T5 | Docs, prompt text consistency, focused and full verification | S1-S5 | inline | |

## Log

- **L1** (user): "antes, otro detalle es que actualmente permitimos trabajar en checkout principal siempre no este en rama main, pero que pasa si hay otro trabajando en main, que pasa si 2 sesiones intentan trabajr en checkout principal sin ODD el cambio e intentan mover rama o ya lo hicieron. Es algo a considerar para no pisarse tambien cuando usan el checkout principal, ademas de que al terminar deben volver autromaticamnete el chekcout principal a main.

como esto se usa con gentle shell ya hay unas y de hecho en panel workspace tenemos ahi para reconocer cada sesion donde trabajan, si esta en un odd (otro worktree entonces) o en checkout principal, pero si esta en checkout principal hay que distiguir si solo eta explorado de momento o comenzo a implementar (creo o cambio rama en checkout principal) ahi deberiamos redirigir oblogaroiamente a que cree un worktree.

Asi que diria que la regla es que si hay mas de una sesion en checkout principal running (igual hay que considerar cuando reanudar, que pasa si yo manual la devolvi a main y reanudo?), ahi solo una tiene el derecho o reclama cheeckout principal para escribir, supongo que seria la primera running que edit/write en checkout principal (ahi le salta el bloqueo que cree worktree o rama) ahi si creo worktree lo libera el checkout principal pues no trabajar ahi, pero si creo rama y movio checkout entonces sigue reclamando, trabajara ahi. Y si otra sesion intenta lo mismo el bloqueo ya no le dice crear worktree o rama, sino solo crea worktree, en ese escenario seria la unica opcion para evitar choques"
- **L2** (decision, user answers): claim release — "Solo al cerrar sesión o salir del checkout"; return to main — "Al cerrar sesión dueña y al salir del checkout"; dirty/conflict fallback — "Intentar switch normal; si falla, dejar rama y avisar".
- **L3** (evidence): prior bugfix branch `fix/cancel-delegation-stale-safepoint` committed `ee3406c` (PR/merge paused at user request until this feature is addressed).
- **L4** (evidence): work moved to isolated worktree `/home/jona/dev/projects/.pi-worktrees/pi-workspaces/primary-checkout-claim` on branch `feat/primary-checkout-claim`; doc saved before first source write.
- **L5** (evidence/verification): T1 commit `4eff641` (schema v6 + primary-claim module; RED 6 failed → GREEN 12 passed, typecheck OK). T2 commit `e44b6d3` (guard/extension claim + branch-switch detection; RED 7 failed → GREEN 93 passed across guard, primary-checkout-claim, session-start, bash-writes; typecheck OK). Slice boundary recorded: T1 = 484 authored lines, T2 = 704 authored lines; delivery shape to choose at publishing (>2 commits and >400 lines).

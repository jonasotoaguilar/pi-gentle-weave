# ODD task detector and auto-close alignment

Fix ODD task/spec/log detection (unknown counts, done/commit detection) and align finished/auto-close with commit-hash evidence and local main.

## Specs

S1: "varias aparecen como unknown nose porque" — every existing ODD task section format (current bullet list and legacy tables with Status/Commit columns) parses without returning unknown.
S2: "el como las detecta como terminada, uno esta terminada si tiene 'done' creo pero tambien podria no poner done pero si el hash del commit, si tiene commit es porque se termine, asi que hay que mejorar el detector de que esta done y el de la cantidad de tasks que toma unknown varias"
S3: "para tag finished era solo el odd, o sea que si odd tiene 4 task que las 4 esten teminadas, de hecho sacaria o de detectar done, lo importante es el commit, la toma como done solo si tiene el sha del commit ahi el odd (no un 1 o algo asi, un sha, no revisa si es real solo que sea un sha/hash) ahi estaria done esa task y con todas done pasa a finished tag, igual considera que tras terminar podria agregar mas taks al odd, ahi ya no seria done, se sacaria hasta que termine las nuevas igual."
S4: "revisa difentes odd, porque en algunos las taks dicen 'Status' y en otras dicen 'Commits' revisa /home/jona/dev/upstream/gentle-shell como es el formato actual del ODD, no deberia tener esta discrepancia, puede que en algun punto cambiaria. Ahi quizas habria que deja esta 'compatibilidad' para detectar done de ODD viejo, documentandolo, y como extra no como la base, la base seria como son los ODD actuale" — current upstream gentle-shell ODD task bullet format is the base; legacy Status-column tables are documented compatibility only.
S5: "ambien con ello ver lo del cerrado automatico, lo de close... detectar las tareas del odd si tiene 4 y las 4 tienen commit hash es que lo termino, y ahi recien comprueba si estan merged, o sea, revisa y compara si los hash de esos commits estan ya en main local si estan es poque esta finished el odd y merged, y ahi atumaticamente lo cierra, o sea close, lo borra/limpia y tag close."
S6: "porque si no tiene ya lo del commit los actuales tendria que ser usando la rama del odd, obtener de ahi todos los sha de commits y comparar y ver si ya estan en main (quizas sea hasta mejor este siempre, comparar la rama commits y no los del odd aunque los tenga) y si estan en main local es que esta merged, y si esta el worktree su odd finished y rama merged en main entonces si limpia, y los limpiados quedan como 'close'"
S7: "igual aprovechá de revisar el detector de tasks y demás" — shared parsing for Workspaces panel progress, ODD panel header stats (tasks/specs/log) and task-row done markers.

## Tasks

- T1 S1-S4,S7: Unify ODD parsing (current bullets + legacy tables, commit-SHA done, specs/logs) across `lib/odd/parse.ts`, `lib/odd-panel/odd-view.ts`, `odd-markdown.ts`; tests + docs — commit 53ae582
- T2 S3,S5,S6: Align finished tag and merge-cycle auto-close with commit-hash/locally merged evidence and close tag; tests — commit ca71517
- T3 S1-S7: Docs update, full checks, independent verification — docs commit 447d70e, branch-detector blocker fix 828bfa7; independent verifier unavailable (provider content filter); local checks 1431+ tests pass

## Log

L1: "igual aprovechá de revisar el detector de tasks y demás" + screenshots (Workspaces `tasks unknown`, ODD header `tasks 0/4 · specs 0 · log 0`, pending markers on commit-hash tasks).
L2: "igual el como las detecta como terminada, uno [Image#6] esta terminada si tiene 'done' creo pero tambien podria no poner done pero si el hash del commit, si tiene commit es porque se termine, asi que hay que mejorar el detector de que esta done y el de la cantidad de tasks que toma unknown varias"
L3: "ambien con ello ver lo del cerrado automatico, lo de close, como los coomiits tiene hash en el odd, seria detectar las tareas del odd si tiene 4 y las 4 tienen commit hash es que lo termino, y ahi recien comprueba si estan merged, o sea, revisa y compara si los hash de esos commits estan ya en main local si estan es poque esta finished el odd y merged, y ahi atumaticamente lo cierra, o sea close, lo borra/limpia y tag close."
L4: "para tag finished era solo el odd... la toma como done solo si tiene el sha del commit ahi el odd (no un 1 o algo asi, un sha, no revisa si es real solo que sea un sha/hash)... igual considera que tras terminar podria agregar mas taks al odd, ahi ya no seria done, se sacaria hasta que termine las nuevas igual."
L5: "de hecho revisa difentes odd, porque en algunos las taks dicen 'Status' y en otras dicen 'Commits' revisa /home/jona/dev/upstream/gentle-shell como es el formato actual del ODD, no deberia tener esta discrepancia, puede que en algun punto cambiaria. Ahi quizas habria que deja esta 'compatibilidad' para detectar done de ODD viejo, documentandolo, y como extra no como la base, la base seria como son los ODD actuale, ahi nose si en Commit o status."
L6: "Igual nose si los ODD estan conectados con las tools de todo de gentle shell, ahi revisa bien para ver lo de detector de task de odd para finished y ver lo del detector para pasar un worktree a close, porque si no tiene ya lo del commit los actuales tendria que ser usando la rama del odd, obtener de ahi todos los sha de commits y comparar y ver si ya estan en main (quizas sea hasta mejor este siempre, comparar la rama commits y no los del odd aunque los tenga) y si estan en main local es que esta merged, y si esta el worktree su odd finished y rama merged en main entonces si limpia, y los limpiados quedan como 'close'"
L7: Upstream evidence: current gentle-shell ODD format is bullet tasks (`- T1 [x] S... — ... Commit: \`sha\``), some older docs use tables with Status or Commit columns; pi-workspaces generated docs use bullet tasks with `— commit <sha>`.

L8: Evidence: real repo ODD files now parse (skill-registry 4/4 tasks, 11 specs, 7 logs; skill-hooks-catalog 4/5 — its `4` is not a SHA; compact-reset 0/1 — its `1` is not a SHA; branch-detector 2/3 and guard-bash-writes 3/3 from commit-hash bullet tasks).

L9: Final checks: npm test green (1431 tests / 140 files after branch-detector regressions), npm run typecheck clean, npm run lint exit 0 (pre-existing warnings only). Independent gentle-ai-verify on 828bfa7 failed at the provider with a content-filter error; reported unavailable and not retried. Auto-close proof combines branch commits in local main, ODD-listed commit hashes as ancestors, and ancestry/tree-equivalence for squash/rebase.

# ODD-first workspaces

Refocus pi-workspaces so a workspace is an ODD (`odd/tasks/<feature>.md`), for Gentle Shell only. Analysis: `docs/odd-workspaces-analysis.md`. Branch fix/panel-keys-session-fork until split.

## Specs

- S1: "el foco del diseno de los workspace serian los odd" and "como un workspace es un odd, podria ser hasta entrecomilla listado de odd los workspace en si. Con las sesiones que lo trabajaron o estan trabajando." One workspace per ODD; the panel lists ODDs with their sessions.
- S2: "tras write/edit de un odd/tasks/.md se reconoce y antes de ejecutar la tool se mueve con un fork llevando sus cambios ... worktree y rama que lleva el mismo nombre del odd que iba a escribir". Writing an ODD moves the conversation (a fork with history) to a worktree and branch named after the ODD, before the tool runs.
- S3: "si es una edicion entonces se revisa si [el] worktree ya existe porque es retomar trabajo, asi que se moveria a ese mismo worktree ya existente." Editing an ODD that has a worktree moves to it.
- S4: "la principal no tiene restricciones ... puede editar por ejemplo en otro paths o por tool bash (python usa harto)". Edits by other tools or paths are recognized too (by effect when the tool cannot be redirected).
- S5: "al moverse deberia salir un mensaje para que sepa que se movio el agente y nosotros." A visible message for the user and the model when the session moves.
- S6: "asi descartamos lo de temporales por worktrees de trabajo reales (de odd), lo temporales serian las delegaciones pero igual serian como sub workspace asociados al padre y el mismo odd." No provisional workspaces; delegations are sub-workspaces of the parent's ODD.
- S7: "sera solo para gentle-shell ... al iniciar se revisa que tenga gentle-pi paquete ... pasaria hacer requisito y da warning si le falta." Gentle Shell only; gentle-pi is required, with a warning when missing.
- S8: "en gentle shell hay algo para reconocer las sesiones activas asi que se puede saber la running, idle." The panel shows running or idle per session from Gentle Shell.
- S9: Decisions (L2): writes in the primary checkout without an ODD are blocked until an ODD exists; a second session on a leased ODD is blocked while the holder is working and offered takeover when idle; the primary mechanism redirects the write before the tool runs, with carry of the ODD file as fallback.

## Tasks

| ID | Specs | Route | Commit |
|----|-------|-------|--------|
| SP1 | S2 | spike: a `write`/`edit` whose `event.input.path` is rewritten in `tool_call` lands in the new path (real Pi process, scripted provider) | |
| SP2 | S2, S5 | spike: guard block with `terminate:true` ends the turn; a move command dispatched at `agent_settled` switches session once and delivers the message | |
| SP3 | S2 | spike: how an extension registers a worktree with Gentle Shell's session registry (`session_worktree_register`) | |
| SP4 | S5 | spike: `pi.sendMessage` with `customType` and `display:true` renders and reaches the model | |
| SP5 | S8 | spike: `agent-status` config-home path and freshness, readable from an extension | |
| T1 | S1-S9 | implementation spec, after the spikes | |

## Log

- L1: user, verbatim: "porque podria ser mejor por odd, o sea tras writre/edit de un odd/tasks/.md se reconoce y antes de ejecutar la tool se mueve con un fork llevando sus cambios (aqui nose si habria que agregar algo que registre los cambios de la sesion para que se mueva solo lo suyo, o directamnte mueve todo y limpie, pues normalmente lo primero es siempre el odd, asi igual cambios pequenos que no necesitan odd queda ahi en main quizas o los prohibimos?) asi el odd que escribi el hace la tool pero se escribe en el nuevo worktree, worktree y rama que lleva el mismo nombre del odd que iba a esvribir, eso es esritura, si es una edicion entonces se revisa si es worktree ya existe porque es retomar trabajo, asi que se moveria a ese mismo worktree ya existente. [Image#10] al moverse deberia salir un mensaje para que sepa que se movio el agente y nosotros. asi descartamos lo de temporales por worktrees de trabajo reales (de odd), lo temporales serian las delegaciones pero igual serian como sub workpace asociados al padre y el mismo odd. o sea, el foco del diseno de los workspace serian los odd, con esto igual quitamos lo de posibles nuevas integracioones futura, sera solo para gentle-shell este plugin, para ese entorno, por lo que ademas al iniciar se revisa que tenga gentle-pi paquete (porque a veces carga uno carga primero que el otro) pasaria hacer requisito y da warning si le falta. asi que primero analiza bien el diseno nuevo igual redisenar o actualizar panel al nuevo foco de odd, pues como un workspace es un odd, podria sera hasta entrecomilla listado de \"odd\" los workapce en si. Con las sesiones que lo trabajaron o estan trabajando. en gentle shell hay algo para reconocer las sesiones activas asi que se puede saber la running, idle. /home/jona/dev/upstream/gentle-shell antes de implementar analisas, investiga y ve los ejemplos o recursos si neccesitas, gentle-shell es lo principal, para el nuevo foco o diseno. Lo que te di es la idea, pero se me debio pasar consideraciones o no es del todo acertada o hay mejores opciones, ahi ve tu con la investigacion y demas"
- L2: user decisions via questionnaire: "Bloquear: exigir un ODD minimo"; "Bloquear si working, ofrecer tomar si idle"; "Redirigir antes de la tool, carry de respaldo"; "Spikes contra Pi real y luego el spec".
- L3: user, verbatim: "sino despues de la tool, como crea el odd o edita y luego se mueve. Llevando el cambio. otra consideracion es que la principal no tiene restircciones como subagentes, puede editar por ejemplo en otro paths o por tool bash (python usa arto), por ejemplo al reanudar trabajo lo que hace es directamente editar el odd que esta en el worktree creado, ahi habria que reconocerlo igual para moverse aunque no seria dificil por la asociacion pero ahi no habria cambio que lleva pues es edito ya en el worktree a mover"
- L4: user, verbatim: "ese es un escenario pero te dije que pienses y analisis los posibles mas, entiendas como trabaja gentle shell y el agente pi"

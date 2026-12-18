# Cheap branch-state detector for primary-checkout protection

Replace per-call git branch probes with a dedicated detector that reads `.git/HEAD` directly, caches only the principal branch, and gates branch-dependent protections on the current branch.

## Specs

S1: "estos para el detector lo mejor seria leer .git/HEAD no? y en base a eso ver si los otros hooks se activan?"
S2: "igual lo haria como detector aparte, porque tanto este como otros se basan en la rama, no seria mejor hacer un detector de rama, si checkout principal esta en main u otra, si esta main todos estos hooks de proteccion se activan, si no esta en main no se activan, y que deteecto lso cambios, si sale de main se apagan, o si vuelve a main se encienden."
S3: "en base a eso ver si los otros hooks se activan" — detached or unreadable HEAD keeps failing closed (unknown branch), not disabled.
S4: Branch-independent protections (managed lease, missing binding, ODD route, delegation) remain active regardless of branch.
S5: Read `.git/HEAD` (including a `gitdir:` file) per call so external branch switches are seen immediately; cache only the principal branch per repo/config.
S6: "bien, adelante con las mejoras" — shared detector feeds the write guard (edit/write + heuristic bash), delegation and reconcile, preserving existing decisions and lowering per-tool_call ms.
S7: "igual es sencillo porque lo hace siempre en checkout principal si la sesion es ahi, si la sesion es en un worktree ese detector y hooks nunca se activan de hecho" — branch-gear detector applies only to the primary-checkout binding; sessions in managed worktrees never run branch checks (their lease/missing guards stay independent).
S8: "y saber si es un worktree igual es facil porque tiene un .git" — `.git` directory is the primary checkout, `.git` file (`gitdir:`) is a linked worktree; the reader handles both.

## Tasks

- T1 S1-S5: Add branch-state module (HEAD reader, cached principal branch, facts) with RED-first tests — commit a216f76
- T2 S1-S6: Wire detector into extension guard, delegation, reconcile and loader; add branch-switch regression tests — commit d13703b
- T3 S1-S6: Update docs, measure latency, run checks and independent verification — pending commit

## Log

L1: "estos para el detector lo mejor seria leer .git/HEAD no? y en base a eso ver si los otros hooks se activan?"
L2: "bien, adelante con las mejoras"
L4: "igual es sencillo porque lo hace siempre en checkout principal si la sesion es ahi, si la sesion es en un worktree ese detector y hooks nunca se activan de hecho"
L5: "y saber si es un worktree igual es facil porque tiene un .git"
L6: Measured: old branch probe via git 2.31 ms/call → new warm primaryBranchFacts 0.0048 ms/call (~480x faster); readHeadBranch 0.0031 ms/call. Full suite 1414 tests pass.
L3: "igual lo haria como detector aparte, porque tanto este como otros se basan en la rama, no seria mejor hacer un detector de rama, si checkout principal esta en main u otra, si esta main todos estos hooks de proteccion se activan, si no esta en main no se activan, y que deteecto lso cambios, si sale de main se apagan, o si vuelve a main se encienden. Asi dejamos aparte la comprobacion de la rama de estos hook, y el detector de rama se encarga de prenderlo/apargarlo, eso mejoraria los tiempos y diseno? que pioensas, o ya estamos bien?"

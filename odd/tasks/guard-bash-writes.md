# Guard bash writes (heuristic)

Cover detectable writes through `bash` in the primary-checkout write guard without blocking read-only commands, unknown plugins/CLIs or commands that only download.

## Specs

S1: "el guard es solo para bloquear escritura si son a main"

S2: "no queremos bloquear otros comandos de lecturas o de plugins o cli ajenas que no conocemos o que desarguen"

S3: "hay que pensar y probar bien, bash es mas complejo, con cadenas y combinacion. Para no bloquear cosas que no son cambios u demas. No queremos falsos positivos o bloquear cosas que estan permitidas"

S4: Heuristic choice (user-selected): "Heurístico: detectar escrituras y bloquearlas" — detect shell redirections, in-place editors, file operations, mutating git commands, inline interpreter writes and heredocs; allow the rest.

S5: "Seria posible cubrir y agregar esos casos a ese guard?"

## Tasks

- T1 S1-S5: Add a pure bash write analyzer with thorough chain/quote/heredoc/substitution tests — commit
- T2 S1-S5: Wire bash analysis into the write guard and its ignore-target path, keeping binding decisions and allowed commands intact — commit
- T3 S1-S5: Update guard docs and run lint/typecheck/test plus independent verification — commit

## Log

L1: "Seria posible cubrir y agregar esos casos a ese guard?"
L2: "hay que pensar y probar bien, bash es mas complejo, con cadenas y combinacion. Para no bloquear cosas que no son cambios u demas. No queremos falsos positivos o bloquear cosas que estan permitidas"
L3: "el guard es solo para bloquear escritura si son a main, no queremos bloquear otros comandos de lecturas o de plugins o cli ajenas que no conocemos o que desarguen"
L4: User chose heuristic policy: "Heurístico: detectar escrituras y bloquearlas" — shell redirections, in-place editors, file ops, mutating git, inline interpreter writes and heredocs; allow the rest.

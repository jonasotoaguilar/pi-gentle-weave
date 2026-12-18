# Guard bash writes (heuristic)

Cover detectable writes through `bash` in the primary-checkout write guard without blocking read-only commands, unknown plugins/CLIs or commands that only download.

## Specs

S1: "el guard es solo para bloquear escritura si son a main"

S2: "no queremos bloquear otros comandos de lecturas o de plugins o cli ajenas que no conocemos o que desarguen"

S3: "hay que pensar y probar bien, bash es mas complejo, con cadenas y combinacion. Para no bloquear cosas que no son cambios u demas. No queremos falsos positivos o bloquear cosas que estan permitidas"

S4: Heuristic choice (user-selected): "Heurístico: detectar escrituras y bloquearlas" — detect shell redirections, in-place editors, file operations, mutating git commands, inline interpreter writes and heredocs; allow the rest.

S5: "Seria posible cubrir y agregar esos casos a ese guard?"

## Tasks

- T1 S1-S5: Add a pure bash write analyzer with thorough chain/quote/heredoc/substitution tests — commit 22e7603 (slice: 1981 authored lines; recorded over the 400-line advisory slice, delivery shape to be chosen when publishing)
- T2 S1-S5: Wire bash analysis into the write guard and its ignore-target path, keeping binding decisions and allowed commands intact — commit 6e85ea4 (379 authored lines; analyzer fast path keeps write/edit and non-blocking bindings free of extra work)
- T3 S1-S5: Update guard docs, measure latency, run lint/typecheck/test plus independent verification — commit 83e4447 (docs); independent gentle-ai-verify S1-S5 PASS on 83e4447, probe 31/31; extra noexec valued-option regression row added after verdict

## Log

L1: "Seria posible cubrir y agregar esos casos a ese guard?"
L2: "hay que pensar y probar bien, bash es mas complejo, con cadenas y combinacion. Para no bloquear cosas que no son cambios u demas. No queremos falsos positivos o bloquear cosas que estan permitidas"
L3: "el guard es solo para bloquear escritura si son a main, no queremos bloquear otros comandos de lecturas o de plugins o cli ajenas que no conocemos o que desarguen"
L4: User chose heuristic policy: "Heurístico: detectar escrituras y bloquearlas" — shell redirections, in-place editors, file ops, mutating git, inline interpreter writes and heredocs; allow the rest.
L5: "igual revisar y probar cuanto demora, tampoco queremos que estos hooks o detecterores retrasen las tools bash/writre/edit normales"
L6: "si es muy complejo o aumenta muchos los ms de las tools revisar opciones diferentes u otros ideas para encararlos"
L7: Verification found false positives `command -v`, `bash -n`, `bash -o noexec` and fd-duplication conflation; all fixed in 59cf328/83e4447 with regression tests; final independent verdict S1-S5 PASS. Latency: analyzer 0.001-0.06 ms/call; fake-host overhead +0.14 ms bash read / +1.46 ms detected bash write; edit/write unchanged.

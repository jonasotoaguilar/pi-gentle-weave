# gentle-pi load probe and docs diagrams

pi-gentle-weave disabled itself in a plain Pi that loads gentle-pi through the
`git:github.com/Gentleman-Programming/gentle-shell` package, and the README and docs still
narrate flows and schemas that belong in Mermaid diagrams.

## Specs

- S1: "me sale que no tengo gentle pi piro si lo tengo, solo que lo tengo como     \"git:github.com/Gentleman-Programming/gentle-shell\""
- S2: "no deberia detectar el paquete sino o su extension principal diria o como lo hace gentle shell con engram plugin /home/jona/dev/upstream/gentle-shell"
- S3: gentle-pi stays a hard requirement: without it no entry loads (no commands, tools, shortcuts or hooks) and one session-start warning names `pi install npm:gentle-pi`.
- S4: "son parte de nuestro entorno no le proyecto, te dije que las leyeras no que mencionaras" — the environment skills are read to produce the docs; the repository's docs never recommend them.
- S5: "igual al readme y/o docs le falta quizas diagramas mermaim, segun skill architecture docs, en vez de narra un flujo o esquema, diaramarlo"

## Tasks

- T1 (S1-S3, inline) — load-safe gentle-pi probe (on-disk Pi settings packages and installed package name when the runtime probe throws during extension loading), tests first. Commit 770da56.
- T2 (S4, inline) — withdrawn: the README suggested the two environment skills and the first docs slice committed that mention; the docs slice was rewritten so neither the files nor the commit history carry it.
- T3 (S5, inline) — Mermaid diagrams in README and docs where a flow is narrated; refresh `verified` front matter. Commits 71b6a7c, pin commit.

## Log

- L1: "haya unos error es me sale que no tengo gentle pi piro si lo tengo, solo que lo tengo como     \"git:github.com/Gentleman-Programming/gentle-shell\" no deberia detectar el paquete sino o su extension principal diria o como lo hace gentle shell con engram plugin /home/jona/dev/upstream/gentle-shell"
- L2: "tambien revia el readme haber si sugye skill architecture docs y conginitive docs"
- L3: "igual al readme y/o docs le falta quizas diagramas mermaim, segun skill architecture docs, en vez de narra un flujo o esquema, diaramarlo"
- L4: "dime porque pensatee en pornerlas, son parte de nuestro entorno no le proyecto, te dije que las leyeras no que mencionaras"
- L5: "y ya las comiteaste, quedaron en el registro mas encima"

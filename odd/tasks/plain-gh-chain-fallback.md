# plain-gh chain fallback

`gh stack` becomes optional for chained PRs: `pr_publish` uses `gh stack` when
detected and falls back to plain `gh` otherwise, reports the backend used, and
the skill documents merging chains built either way.

## Specs

- **S1** — user, verbatim: "Haremos que gh stack no sea obligatorio para cadenas, si la tool la detecta en el sistema lo usa, sino usa gh normal"
- **S2** — user, verbatim: "en el output reporta directo que usa si gh normal o gh stack"
- **S3** — user, verbatim: "en skill habría que poner como mergear una cadena con gh stack que ya lo tiene y cadenas que fueron con gh base. Así el plugin no queda com requisitos sino con compatibilidad extra mejorará com ciertos agregados"
- **S4** — user, verbatim: "Igual revisas docs/skills para ver como ajustar las tools y skill"

## Tasks

- T1 | S1, S2 | inline | done — c9ddc0d (plain-gh backend selection with `ghStackAvailable` input, exit 9 fallback on init and submit, `PublishBackend` outcome field, `backend: gh stack` / `backend: gh` summary line, gh-stack gate and requirement wording removed from extension; core and tool tests)
- T2 | S1, S4 | worker | done — 277a386 (hiddenSkillNames single-direction, pi-workspaces gh-stack plumbing removed, hidden-skills tests updated)
- T3 | S3, S4 | worker | done — 7264a93 (pr-strategy skill, merge/rebase-fix references, README, docs/authoring, docs/testing, skill tests; SKILL.md 3,330 B, merge.md 2,775 B, rebase-fix.md 2,852 B)

## Log

- **L1** (user): "Las cadenas igual se puede armas con gh normal, investiga como, skills, plugins y demás.

Haremos que gh stack no sea obligatorio para cadenas, si la tool la detecta en el sistema lo usa, sino usa gh normal, y en el output reporta directo que usa si gh normal o gh stack y en skill habría que poner como mergear una cadena con gh stack que ya lo tiene y cadenas que fueron con gh base. Así el plugin no queda com requisitos sino con compatibilidad extra mejorará com ciertos agregados"
- **L2** (user): "Igual revisas docs/skills para ver como ajustar las tools y skill"
- **L3** (research, decisions): web research confirmed `gh stack` is the github/gh-stack extension: `init` only writes local state, `submit` pushes all branches (atomic multi-ref, force-with-lease), creates PRs bottom-up (each base = previous layer; draft unless `--open`) and links a server-side stack object; exit 9 is the repo-level stacks-disabled gate from submit; `gh pr merge` is rejected for PRs in a server-side stack so stack chains must merge with `gh stack merge`. Plain-gh chains are just PRs whose base is the previous layer branch: merge bottom-up, explicitly retarget the next PR with `gh pr edit <n> --base`, and rebase the next layer after a squash/rebase merge. Decisions: probe once in the extension, pass `ghStackAvailable` to `publishChain` (omitted = attempt `gh stack`); fall back to plain gh when unavailable, on init exit 9, and on submit exit 9 when `gh stack view` shows no layer PR; single-pr reports `backend: gh`; the hidden-skill flip was removed so `gh stack` is optional extra compatibility, not a requirement.
- **L4** (evidence): commits c9ddc0d (T1), 277a386 (T2), 7264a93 (T3) on `feat/plain-gh-chain-fallback`, 1,069 authored changed lines across 3 slices; feature doc committed separately. Checks: typecheck clean, biome check exit 0 (warnings pre-existing), focused suites green (chained-pr publish + tool 267, hidden-skills 21, pr-strategy skill 16), full suite 209 files / 2,671 tests: 2,650 passed, 21 failed across 3 files (tests/core/skills/skill-registry.test.ts, tests/pi/skills-command.test.ts, tests/pi/skill-hooks.test.ts) — the identical 16+5 failures reproduce on base 54a7f2e with the same environment (GENTLE_PI_AGENT_HOME redirects `~/.pi` registry paths to `~/.gentle-shell`); no failure comes from this change. No push/PR/merge yet.

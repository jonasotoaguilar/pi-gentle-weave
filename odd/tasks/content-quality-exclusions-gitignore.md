# content-quality exclusions and audit gitignore

Default comment-quality exclusions for tests and other non-review folders/types, plus gitignore
respect in the repo-wide comment audit.

## Specs

- **S1** — user, verbatim: "si, igual excluiria ahi, por ejemplo test/ u otras carpetas/typos, no en todo hay que evaliar comentarios" — the default content-quality exclusions cover test folders and test file types (e.g. `tests/`, `test/`, `__tests__/`, `*.test.*`, `*.spec.*`) and other non-review folders/types already treated as non-source by the repo, while keeping the config override behavior.
- **S2** — user, verbatim: "ademas que audit debe respetar gitignore si es que no lo hjace aun." — `comments_audit` skips paths ignored by `.gitignore`.
- **S3** — existing behavior stays: per-edit hook and audit keep honoring custom `exclusions` config, and the deterministic benchmark harness still evaluates its fixture corpus explicitly.

## Tasks

- T1 | S1 | inline | done — b53d497 (default globs: test files/roots + walker dirs)
- T2 | S2 | inline | done — b53d497 (audit walk honors .gitignore via git ls-files, fail-open)
- T3 | S1, S2, S3 | inline | done — b53d497 (corpus profile, tests, docs, checks)

## Log

- **L1** (user): "si, igual excluiria ahi, por ejemplo test/ u otras carpetas/typos, no en todo hay que evaliar comentarios, ademas que audit debe respetar gitignore si es que no lo hjace aun."
- **L2** (decision): user chose the recommended scope: exclude test files/roots and align the hook defaults with the audit walker skip dirs; strip those globs in the corpus profile; audit respects .gitignore.
- **L3** (evidence): T1-T3 committed as b53d497. New defaults in `DEFAULT_EXCLUDED_PATH_GLOBS`: `*.test.*`, `*.spec.*`, `__tests__/**`, `test/**`, `tests/**`, `.git/**`, `dist/**`, `build/**`, `coverage/**`, `target/**`, `.next/**`, `out/**`, `.turbo/**`, `.pi/**`, `.pi-worktrees/**`. `collectAuditFiles` filters through `git ls-files -z --cached --others --exclude-standard` and fails open outside git. Checks: focused 27 files / 400 passed, full suite 209 files / 2668 passed, typecheck clean, biome exit 0; benchmark gates all PASS (corpus/feedbackCost baseline mismatch identical on clean main, pre-existing).
- **L4** (decision): slice boundary: b53d497 on `feat/content-quality-skill-injection`; no push, PR or merge performed.

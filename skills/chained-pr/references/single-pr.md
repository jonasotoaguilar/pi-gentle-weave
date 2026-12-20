# Single PR delivery

Single PRs are opened with plain `gh pr create`; never call `chained_pr` for them.

- Target: resolve the repository from `origin`; take the base from the target's default branch or the user's selection — never assume `main`. Pass `--repo <owner/repo>` and `--base <base>` explicitly, and open or merge only within the user's authorization.
- Title: the PR title must be conventional — `type(scope): description` or `type: description` (type one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`; optional lowercase scope `a-z0-9._-`; optional `!` for a breaking change; description after `: `).
- Template: use the repository's PR template in order (`.github/PULL_REQUEST_TEMPLATE.md`, `.github/pull_request_template.md`, `docs/PULL_REQUEST_TEMPLATE.md`, `docs/pull_request_template.md`, `PULL_REQUEST_TEMPLATE.md`, `pull_request_template.md`); if none exists use `assets/PULL_REQUEST_TEMPLATE.md`.
- Body: fill `What and why` and `How it was tested` from the commit description and evidence; record only commands actually run; never attest an unverified check; mark only checklist items that actually passed.
- Issue: link a supplied issue with `Closes`/`Fixes`/`Resolves #N`, or `Refs #N` when not closing; omit it when none is supplied.
- Labels: apply an existing matching type label when the repository uses one (`feat`/`perf` → `enhancement`, `fix` → `bug`, `docs` → `documentation`); never create labels.
- CI and merge: follow the target repository's contribution policy; merge only once required CI passes.
- Command: write the filled body to a file, then run `gh pr create --repo <owner/repo> --base <base> --title "<conventional title>" --body-file <body-file>`.

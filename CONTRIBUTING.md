# Contributing

## Setup

```bash
git clone https://github.com/jonasotoaguilar/pi-workspaces.git
cd pi-workspaces
npm ci
npm run lint && npm run typecheck && npm test
```

Node.js >= 22.19 is required (see `.nvmrc`).

## Workflow

1. Open or pick an issue describing the problem and the expected behavior.
2. Branch from `main` (`feat/…`, `fix/…`, `docs/…`, `chore/…`).
3. Write the test for each rule you change first, observe it fail, then make it pass.
4. Open a pull request using the template. The `ci` check must be green before merge.

Keep pull requests reviewable: roughly 400 changed lines or fewer, with tests and docs alongside the
behavior they cover. Split larger work into a chain of focused PRs.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`,
`refactor:`, `chore:`, `ci:`. Use `!` or a `BREAKING CHANGE:` footer for breaking changes. Do not add
`Co-Authored-By` trailers.

## Quality gates

| Command | Gate |
|---|---|
| `npm run lint` | Biome lint and format check |
| `npm run typecheck` | TypeScript strict type check |
| `npm test` | Vitest |
| `npm pack --dry-run` | Published package contents |

`npm run format` applies Biome fixes.

## Invariants for changes

- Never write to a user's primary checkout, index, HEAD, branch or stash from a worker path.
- Never delete unpublished work, sessions or branches as a side effect.
- Fail closed when identity, ownership or runtime binding is uncertain.
- Do not add a delegation tool; integrate with existing ones through documented hooks.
- Do not claim a capability until a real-runtime test covers it.

Generated technical artifacts (code, comments, commit messages, docs) are written in English.

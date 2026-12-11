# pi-workspaces

Workspace isolation for the [Pi](https://github.com/earendil-works/pi) coding agent.

Concurrent agents sharing one working directory invalidate each other's reads, overwrite edits and make
ownership of changes ambiguous. This extension protects the primary checkout, runs write-capable and
verification agents in private Git worktrees, and reconciles their results back into the parent
workspace. Existing delegation tools (Gentle Shell) keep owning orchestration; this package owns the
workspace lifecycle.

> **Status: pre-release, in development.** No version is published yet and no capability is claimed
> until the compatibility spike and the real-runtime integration tests pass. See
> [docs/compatibility.md](docs/compatibility.md) for what has been verified so far.

## What it will do

- Keep the primary checkout protected; each unit of work runs in a persistent managed worktree.
- Give each Worker and Verify agent an independent worktree initialized from the parent's current state;
  Explore stays read-only on the parent.
- Capture each worker's delta as a changeset and integrate it with a journaled three-way reconciliation.
- Provide a `/workspace` manager to create, resume, move, suspend and archive workspaces.

The full specification is in [PRD.md](PRD.md).

## Requirements

- Node.js >= 22.19
- Git
- Pi (`@earendil-works/pi-coding-agent`) 1.10.x
- Linux first; other platforms are not yet validated

## Install

Not published yet. For local development, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

```bash
npm ci
npm run lint        # Biome: lint + format check
npm run typecheck   # tsc --noEmit
npm test            # Vitest
```

## Documentation

| Document | Purpose |
|---|---|
| [PRD.md](PRD.md) | Product specification |
| [docs/compatibility.md](docs/compatibility.md) | Pi / Gentle Shell capability matrix and blockers |
| [docs/releasing.md](docs/releasing.md) | Release process and npm Trusted Publishing setup |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Workflow, commit and PR conventions |
| [SECURITY.md](SECURITY.md) | Reporting vulnerabilities and security boundaries |

## License

[MIT](LICENSE)

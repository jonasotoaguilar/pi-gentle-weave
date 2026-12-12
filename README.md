# pi-workspaces

Workspace isolation for the [Pi](https://github.com/earendil-works/pi) coding agent.

Concurrent agents sharing one working directory invalidate each other's reads, overwrite edits and make
ownership of changes ambiguous. This extension protects the primary checkout, runs write-capable and
verification agents in private Git worktrees, and reconciles their results back into the parent
workspace. Existing delegation tools (Gentle Shell) keep owning orchestration; this package owns the
workspace lifecycle.

> **Status: pre-release, not published.** No version is on npm yet, no compatibility or benchmark
> result about a real runtime is claimed, and every Pi-facing test runs against a fake host. See
> [docs/compatibility.md](docs/compatibility.md) for the capability matrix and the limits of this
> build.

## What it does

- Keeps the primary checkout protected: write-family tools are blocked there and no workspace is
  created for a session that starts in it.
- Gives each Worker and Verify agent an independent worktree initialized from the parent's current
  state; Explore stays read-only on the parent and creates nothing.
- Captures each worker's delta as a changeset on a private ref and integrates it with a journaled
  three-way reconciliation that stages content without ever committing.
- Holds one writer lease per workspace, fenced by a monotonic generation.
- Provides a two-pane `/workspace` manager plus commands to create, resume, rename, suspend, archive,
  remove and clean up workspaces.

The full specification is in [PRD.md](PRD.md).

## Requirements

- Node.js >= 22.19 (the extension and the launcher are loaded as TypeScript, without a build step)
- Git
- Pi (`@earendil-works/pi-coding-agent`) 1.10.x, installed as a peer dependency
- Gentle Shell 5.3.0 when you want delegation isolation (the only implemented delegation adapter)
- Linux first; other platforms are not validated

## Install

The package is not published yet. Once it is on npm:

```bash
pi install npm:@jonasotoaguilar/pi-workspaces
```

That registers the extension with Pi. The launcher is a package bin, so it also needs the package
where a binary is available:

```bash
npm install -g @jonasotoaguilar/pi-workspaces   # provides the `pi-workspaces` command
```

From a clone, run the launcher directly with `node src/cli/launch.ts`.

## Quick start

Start Pi inside a managed workspace instead of the primary checkout:

```bash
cd /path/to/your/repo
pi-workspaces                 # create or reuse the latest managed workspace and start Pi in it
pi-workspaces --new           # start in a fresh workspace
pi-workspaces --name feature  # start in a named workspace (created when it does not exist)
pi-workspaces --print         # print the workspace path and exit, without starting Pi
pi-workspaces -- --model x    # everything after -- is passed to Pi unchanged
```

The launcher resolves the repository and the configuration, creates or reuses a managed root
workspace, and execs Pi inside it. It never starts Pi in the primary checkout, never moves an
existing conversation to another workspace, and it refuses to start when isolation is disabled or
when the workspace is leased by another live session.

Workspaces are created next to the repository, never inside it:

| Kind | Path |
|---|---|
| Provisional root | `<parent>/.pi-worktrees/<project>-<short-id>` |
| Identified root | `<parent>/<project>-worktrees/<slug>-<short-id>` |
| Worker / verify child | `<parent>/.pi-worktrees/.children/<project>-<id>` |

## Commands

| Command | What it does |
|---|---|
| `/workspace` | Opens the two-pane manager: status filter, workspace list, session rows, and the actions New, Rename, Suspend/Resume, Remove, Move and Cleanup |
| `/workspace-new [name] [base]` | Creates a durable root workspace from the configured base (or `HEAD`) |
| `/workspace-status` | Reports the resolved configuration switches, pinned versions, adapter capabilities, workspace binding, leases, pending integrations and incomplete journal entries |
| `/workspace-cleanup` | Previews the scoped cleanup of unused provisional workspaces, asks for confirmation and then executes exactly that previewed plan |

## Known limitations

- **No lazy first-prompt routing.** Pi 1.10 cannot hold the first prompt or rebuild a running session
  on another cwd, so the launcher is the supported start path. A session that starts in the primary
  checkout stays unbound and read-only for write-family tools.
- **No real-runtime validation yet.** Pi-facing behaviour is tested against a fake host, and no test
  runs against a real Gentle Shell installation.
- **PID-reuse detection is Linux-only.** The lease and lock owner marker comes from `/proc`; on other
  platforms liveness falls back to a plain pid check.
- **No notification hook before delivery.** Integration results are reported through a correlated
  message after the fact, and execution status is reported separately from integration status.
- **No release automation run.** Nothing is published until the maintainer configures npm Trusted
  Publishing.

## Development

```bash
npm ci
npm run lint        # Biome: lint + format check
npm run typecheck   # tsc --noEmit
npm test            # Vitest
npm run bench       # deterministic benchmark harness (prints a Markdown table)
```

## Documentation

| Document | Purpose |
|---|---|
| [PRD.md](PRD.md) | Product specification |
| [docs/architecture.md](docs/architecture.md) | Module map, durable state layout and invariants |
| [docs/configuration.md](docs/configuration.md) | Every configuration field with its default |
| [docs/compatibility.md](docs/compatibility.md) | Pi / Gentle Shell capability matrix and limits |
| [docs/testing.md](docs/testing.md) | Test layout and which PRD section 13 gates are covered |
| [benchmarks/README.md](benchmarks/README.md) | What the benchmark harness measures and what it does not |
| [docs/releasing.md](docs/releasing.md) | Release process and npm Trusted Publishing setup |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Workflow, commit and PR conventions |
| [SECURITY.md](SECURITY.md) | Reporting vulnerabilities and security boundaries |

## License

[MIT](LICENSE)

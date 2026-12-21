# pi-workspaces — documentation

pi-workspaces is a Pi extension package for workspace isolation: it protects the primary checkout,
routes ODD work and worker delegations into managed Git worktrees, keeps durable state in a local
SQLite registry, and exposes `/workspace`, `/files` and `/odd` TUI panels plus commands and shortcuts.
Run it locally with Node.js >= 22.19 and Pi; see the [root README](../README.md) for install, commands,
configuration defaults and development checks (`npm ci`, `npm test`, `npm run typecheck`, `npm run lint`).

## Start here

- [Glossary](glossary.md) — domain terms and code references.
- [System context (C4 level 1)](architecture/c4-context.md) → [Containers (C4 level 2)](architecture/c4-containers.md).
- [Design](design.md) — behavior, flows and states; [Architecture module map](architecture.md) — modules, durable state layout, invariants.
- [Configuration](configuration.md), [Compatibility](compatibility.md), [Testing](testing.md), [Releasing](releasing.md), [LLM-facing messages](llm-messages.md), [Authoring tools, guards, messages and skills](authoring.md).
- [LLM design skill](skills/llm-design/SKILL.md) — general rules for everything an LLM reads or calls: tools, schemas, outputs, skills, guards, reminders, and the token/effectiveness trade-off.
- Historical: [ODD-first workspaces analysis](odd-workspaces-analysis.md) records the original design analysis; current behavior lives in the feature docs below. The product specification is [PRD.md](../PRD.md).

## Features

| Feature | What it does |
|---|---|
| [Workspace panels](features/workspace-panels/README.md) | `/workspace` manager (`alt+e`), `/files` changes picker (`alt+p`), `/odd` reader (`alt+o`): components, key contracts, candidate inspection, search, header notices/confirms. |
| [ODD worktrees](features/odd-worktrees/README.md) | ODD-first root worktrees: ODD write routing creates/reuses a worktree, session association/move, ODD tags (`in progress`/`finished`/`unfinished`), shared or versioned `odd/` layouts, `/odd-tracked` local exclude toggle, auto-close via merge cycle across registered projects, restore, `/odd` listing origin/stats. |
| [Isolated delegation](features/isolated-delegation/README.md) | Worker child worktrees under `.workers/<id>`: Gentle Shell intercept/role policy, leases, completion capture, retained changesets, `candidate_changes` and panel integrate/discard, child cleanup. |
| [Workspace lifecycle](features/workspace-lifecycle/README.md) | Creation intent/provisioning, naming/layout/identity markers, session discovery/binding, writer leases and guard, close/restore/cleanup with live-session protection, merge cycle. |
| [Content Quality](features/content-quality/README.md) | Advisory, non-blocking feedback on agent-written code comments (comments and docstrings) through the `tool_result` handler, the 10-rule catalog, the preventive `content-quality` skill (one reference) and its evaluation harness. |

## Operations and security

- [Configuration](configuration.md) — every `piWorkspaces` setting and default.
- [Releasing](releasing.md) — tag-driven npm Trusted Publishing; no repository release notes file.
- [Testing](testing.md) — test layout and coverage gates.
- [LLM-facing messages](llm-messages.md) — guard/refusal wording evidence and rules.
- [Authoring tools, guards, messages and skills](authoring.md) — how to add or change a tool, guard, skill or hooks manifest and the checks that pin it.
- Security scope: this package keeps state locally under `<stateDir>` (default `~/.pi/workspaces`),
  stores no credentials or file contents in the registry/debug log, and copies allowlisted dotenv files
  as private worktree copies; no formal `security/` threat model document exists yet (`TBD (owner: maintainers)`).
  Open a private report via [SECURITY.md](../SECURITY.md).

## Keeping this current

Every document lists the code it describes (`sources`) and the commit it was last checked at
(`verified`). Run the architecture-docs skill check (`node <skill>/scripts/docs-check.mjs --docs docs`)
to find stale documents, invalid front matter, broken links or malformed Mermaid fences, and the
`update` workflow to bring them up to date with code changes.

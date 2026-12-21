---
title: pi-gentle-weave — documentation
owner: TBD
sources:
  - README.md
  - extensions/**
  - lib/**
  - skills/**
verified: 71b6a7c
status: current
---

# pi-gentle-weave — documentation

pi-gentle-weave is the automatic development workflow for [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell)
and Pi. On top of Pi's extension host it routes ODD work into managed Git worktrees, isolates delegated
workers in private child worktrees, keeps durable state in a local SQLite registry, governs skills and
their hooks, enforces comment standards and publishes single or chained PRs from conventional commits.
It does not add prompts to Gentle Shell and does not change how Gentle Shell delegates: it automates the
workspace, review, quality and publication loop behind the scenes.

**gentle-pi is a hard requirement** (`lib/gentle-pi-requirement.ts`): every entry refuses to load without
it and warns at session start with `pi install npm:gentle-pi`.

The product name is pi-gentle-weave; existing identifiers keep their names for compatibility: the
`piWorkspaces` settings key, `PI_WORKSPACES_*` environment variables, the `~/.pi/workspaces` state
directory, `refs/pi-workspaces/*` refs, the managed `info/exclude` marker lines and the entry file
`extensions/pi-workspaces.ts`.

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
| [Skill governance](features/skill-governance/README.md) | Global and project skill registries and the `/skills` panel: scope tags, enable/disable per project, project and hooks overrides, hooks view; hook manifests (`pretool`, `posttool`, `prompt`, `readFirst`) enforced in primary and child sessions; skill read guard; superseded `gentle-ai-chained-pr`/`gentle-ai-branch-pr` hiding. |
| [PR publishing](features/pr-publishing/README.md) | Always-active commit and `gh pr create` guards (conventional subject, `What and why:` / `How it was tested:` one-line paragraphs, `Risk:` trailer); the `pr_publish` codemode tool (`single-pr`, `stacked-to-main`, `feature-branch-chain`) with per-layer bodies and `gh stack`/plain `gh` backends; `/pr-strategy` modes, repo override and user-wide default; `readFirst` gate on `pr_publish`. |
| [Workspace panels](features/workspace-panels/README.md) | `/workspace` manager (`alt+e`), `/files` changes picker (`alt+p`) with added-line marks, fragments and comments, `/odd` reader (`alt+o`): components, key contracts, candidate inspection, search, header notices/confirms. |
| [ODD worktrees](features/odd-worktrees/README.md) | ODD-first root worktrees: ODD write routing creates/reuses a worktree and attaches the session, ODD tags (`in progress`/`finished`/`unfinished`), shared or versioned `odd/` layouts, `/odd-tracked` local exclude toggle, auto-close via merge cycle across registered projects, restore, `/odd` listing origin/stats. |
| [Isolated delegation](features/isolated-delegation/README.md) | Worker child worktrees under `.workers/<id>`: Gentle Shell intercept/role policy, leases, completion capture, retained changesets, `candidate_changes` and panel integrate/discard with three-way reconciliation, child cleanup, content-quality skill injection. |
| [Workspace lifecycle](features/workspace-lifecycle/README.md) | Creation intent/provisioning, primary-checkout claim, naming/layout/identity markers, session discovery/binding, writer leases and guard, close/restore/cleanup with live-session protection, merge cycle. |
| [Content Quality](features/content-quality/README.md) | Advisory, non-blocking feedback on agent-written code comments (comments and docstrings) through the `tool_result` handler, the 10-rule catalog, the preventive `content-quality` skill (one reference), `readFirst` on `comments_audit`, user-wide default and per-repo marker, and its evaluation harness. |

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

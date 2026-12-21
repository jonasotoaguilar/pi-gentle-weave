---
title: Testing — layout and coverage gates
owner: TBD
sources:
  - tests/**
  - package.json
  - vitest.config.ts
verified: f060f31
status: current
---

# Testing

## Commands

| Command | Gate |
|---|---|
| `npm test` | Vitest: unit and integration tests under `tests/` |
| `npm run typecheck` | `tsc --noEmit` (strict) |
| `npm run lint` | Biome lint and format check |
| `npm run bench` | Deterministic benchmark harness ([benchmarks/README.md](../benchmarks/README.md)) |

Tests create their state under the system temp directory (`mkdtemp`) and remove it in teardown.
Nothing is created inside the project checkout.

## Test layout

| Path | Scope |
|---|---|
| `tests/core/git/` | Git runner, repository identity, worktrees, snapshot, changeset, merge |
| `tests/core/registry/` | SQLite registry, migrations, journal, locks, leases, process identity |
| `tests/core/lifecycle/` | Create, recover/adopt, transitions, removal |
| `tests/core/reconcile/` | Integration, preservation, recovery, retention, safe points, roles, notifications |
| `tests/core/session/`, `tests/core/odd/`, `tests/core/naming/` | Routing, ODD binding and identity, ODD parsing, names and layout, archive restore, project session discovery and import |
| `tests/core/cleanup/`, `tests/core/provision/`, `tests/core/hooks/`, `tests/core/indexadapter/` | Cleanup preview/execute, provisioning, hooks, optional index adapter |
| `tests/core/adapter/`, `tests/core/roles/`, `tests/core/prompt/` | Adapter capabilities, classification, interception, continuation, prompt blocks |
| `tests/core/diagnostics/` | Diagnostic report and its rendering |
| `tests/core/observability/` | Opt-in debug log: documented fields, per-line bounds, rotation and the payload-free guard |
| `tests/core/config/` | Guard that every configuration key documented in `docs/configuration.md` exists in code or says it is inert |
| `tests/pi/` | Extension wiring against a fake Pi host: guard, delegation, completion, commands, prompt injection, TUI, `piWorkspaces` settings resolution |
| `tests/fixtures/` | Reusable PRD section 13 fixture builders, one end-to-end test and the secret-leak guards |

## Fixture builders (`tests/fixtures/`)

Reusable builders for the deterministic part of the PRD section 13 fixture matrix:

- `createFixtureRepository({ layout, dirty, files, oddFeatures })` — a real Git repository in a temp
  directory. `layout: "monorepo"` adds `packages/*` and `apps/*` workspaces; `dirty: true` applies
  the staged, unstaged, untracked, deleted, binary, mode-change and symlink cases (paths in
  `DIRTY_CASES`).
- `writeOddFeatures(repo, slugs)` — ODD task files with more than one feature, in the format the
  parser reads.
- `headRevision`, `indexEntries`, `statusEntries`, `worktreePaths` — stable snapshots of a checkout,
  so a test can compare the parent index before and after an operation.
- `createFixtureHarness()` — tracks every directory it creates and removes it in teardown.

`tests/fixtures/end-to-end.test.ts` is the one end-to-end test of the path the current code
supports: create a managed root workspace, capture a snapshot, capture a worker changeset,
reconcile it into the primary checkout, then preview the scoped cleanup. It asserts the final
contents, that the parent index only gains the integrated paths, that `HEAD` never moves, that the
dirty parent cases survive, and that the preview marks the workspace protected and removes nothing.

## PRD section 13 acceptance gates

Status is about automated tests in this repository at this commit. "Not covered" is not a claim
that the behaviour is missing, only that no test proves it.

### Covered

| Gate | Test |
|---|---|
| Zero lost edits (parent staged, unstaged, untracked and deleted changes preserved) | `tests/core/reconcile/preservation.test.ts`, `tests/fixtures/end-to-end.test.ts` |
| Zero silent conflicts (overlap is reported and the parent is left unchanged) | `tests/core/git/merge.test.ts`, `tests/core/reconcile/integration.test.ts` |
| Zero unintended user-visible commits (`HEAD` never moves) | `tests/core/reconcile/integration.test.ts`, `tests/fixtures/end-to-end.test.ts` |
| Zero root checkout writes by supported workflows | `tests/pi/guard.test.ts`, `tests/pi/guard-ignored.test.ts`, `tests/pi/session-start.test.ts`, `tests/core/git/snapshot.test.ts`, `tests/core/git/changeset.test.ts`, `tests/fixtures/end-to-end.test.ts` |
| Zero verifier changes merged | `tests/core/reconcile/roles.test.ts`, `tests/core/reconcile/publication-regressions.test.ts` |
| Zero explorer worktrees on the supported read-only path | `tests/core/adapter/prepare.test.ts`, `tests/core/lifecycle/create.test.ts`, `tests/pi/delegation.test.ts` |
| Exact recovery after injected failures | `tests/core/reconcile/recovery.test.ts`, `tests/core/reconcile/publication-regressions.test.ts`, `tests/core/lifecycle/create.test.ts`, `tests/core/lifecycle/transitions.test.ts` |
| Cleanup never offers a workspace a person created; live-session roots and children (even force) are skipped | `tests/core/cleanup/preview.test.ts`, `tests/core/cleanup/force.test.ts`, `tests/fixtures/end-to-end.test.ts` |
| Zero removal of unregistered repositories or unsettled children | `tests/core/cleanup/preview.test.ts`, `tests/core/cleanup/children.test.ts` |
| Tabs show only what has something; `A` widens to every project | `tests/pi/tui/tabs.test.ts`, `tests/pi/tui/filter.test.ts` |
| A retained worker result is decided by the root parent only | `tests/pi/tool-reconcile.test.ts` (integrate/discard, no commit, child removal, root-only refusal, codemode exposure) |
| Candidates render as a `Sessions │ candidates` tab (Tab switches only when both exist, full-height active list, task labels), Enter inspects in `/files`, and I/X confirm | `tests/pi/tui/integrations.test.ts`, `tests/pi/delegation-task-label.test.ts` |
| ODD reader shows fixed task/spec/log stats, task status markers, origin workspace labels and AND search | `tests/odd-panel/odd-panel.test.ts`, `tests/odd-panel/odd-panel-modules.test.ts` |
| Resuming a conversation and starting one in another workspace switch the session | `tests/pi/session-switch.test.ts` |
| The package layout and the purity of the modules | `tests/architecture.test.ts` |
| Lossless suspension and reactivation | `tests/core/lifecycle/transitions.test.ts` |
| Successful restoration of archived eligible sessions | `tests/core/session/restore.test.ts` |
| Complete project session discovery (sessions recorded for this project are found, classified and imported) | `tests/core/session/discover.test.ts` |
| Deferred physical relocation applies at a safe boundary | `tests/core/lifecycle/pending-moves.test.ts` |
| Guarded individual removal | `tests/core/lifecycle/removal.test.ts`, `tests/pi/tui/keys.test.ts` |
| No silent wrong-workspace resume | `tests/core/session/routing.test.ts`, `tests/pi/session-start.test.ts` |
| No session loss on archive or relocation | `tests/core/lifecycle/removal.test.ts`, `tests/core/registry/registry.test.ts` |
| No automatic second ODD rename | `tests/core/naming/naming.test.ts`, `tests/core/session/binding.test.ts` |
| No automatic session identity overwrite, at most one automatic identity decision per session | `tests/core/session/identity.test.ts`, `tests/core/registry/registry.test.ts` |
| No additional model invocation for naming | `tests/core/session/identity.test.ts` (the title is derived, never generated) |
| No automatic deletion of unpublished work | `tests/core/lifecycle/removal.test.ts`, `tests/core/cleanup/children.test.ts` |
| No duplicate active writers per persistent workspace | `tests/core/registry/leases.test.ts`, `tests/pi/guard.test.ts`, `tests/pi/session-start.test.ts` |
| Role prompts preserve upstream rules and reflect runtime capabilities | `tests/core/prompt/prompt.test.ts`, `tests/pi/prompt.test.ts` |
| Clean deterministic cases preserve final contents and parent index | `tests/fixtures/end-to-end.test.ts`, `tests/core/reconcile/preservation.test.ts` |
| A prompt in the primary checkout creates no workspace and switches nothing | `tests/pi/routing.test.ts`, `tests/pi/session-start.test.ts` |
| Deterministic performance measured without thresholds | `benchmarks/run.mjs` (`npm run bench`) |
| Chained PR chain from one branch's conventional commits: layer branches at cumulative SHAs, feature tracker, silent labels, two-pass bodies with `#PR` Chain Context and end-of-body checklists (wrapped commit paragraphs reflowed), mandatory `checks` preflight whose refusal lists the exact items, single-pr publishing any commit count, `gh stack` and plain-`gh` chain backends (with `backend` reported), exit 9 fallback to plain `gh` and exit 3 conflict outcomes, compact summary; always-active bash guards for commit messages (conventional subject, one-line body paragraphs, `Risk:` trailer, `-m`/`-F`/`-F -` heredoc, aggregated format error) and `gh pr create` conventional titles | `tests/core/chained-pr/`, `tests/pi/chained-pr-tool.test.ts` |
| Superseded `gentle-ai-chained-pr` and `gentle-ai-branch-pr` marked `disableModelInvocation` in the host skill list and their registry entries set `enabled: false` by name in primary and child sessions with their triggers muted (Gentle Shell effective block stops listing them); delegated children run the non-prompt skill hooks (`pretool` block-once, read-settling, `posttool` steering) from the host list when present or from the parent's existing registries read-only when the host catalog is empty — global plus the parent workspace's project registry (parent record via `parentWorkspaceId`, falling back to the repository primary path), never the child's own cwd registry, and no file created in the child cwd; prompt and `/skill:` settling disabled in children and workspace routing/guards still primary-only; child and piWorkspaces-disabled sessions skip the registry refresh (never calling `updateSkillRegistries` in children) but still sync existing superseded entries' `enabled` flags to the toggle, creating no registry file when none exists; the superseded skills always stay hidden while `pr-strategy` is present (no flip; `gh stack` is optional extra compatibility, not a requirement — chains fall back to plain `gh` and the output reports `backend: gh`), in children derived from registry names alone too; `pr-strategy` skill ships the canonical complete hooks object identical to its registry entry | `tests/core/skills/hidden-skills.test.ts`, `tests/pi/hidden-skills.test.ts`, `tests/pi/skill-hooks.test.ts`, `tests/core/skills/pr-strategy-skill.test.ts`, `tests/core/skills/hooks-manifest-format.test.ts` |

Also covered as supporting behaviour: serialised simultaneous integrations
(`preservation.test.ts`), parent changes while a worker runs (`preservation.test.ts`), binary and
mode changes (`preservation.test.ts`), crash/restart during apply (`recovery.test.ts`), stale
verifier reporting (`notification.test.ts`), dependency reuse and private copies with the
shared-mutation refusal (`tests/core/provision/provision.test.ts`), consistent index export and
incremental sync (`tests/core/indexadapter/indexadapter.test.ts`), `piWorkspaces` settings
resolution with its per-field fallback and wholesale list replacement (`tests/pi/config.test.ts`),
and the debug log staying off, bounded and rotating (`tests/core/observability/debug-log.test.ts`,
`tests/core/lifecycle/debug-log.test.ts`).

The manager's recovery action, the once-per-start session import with its
coalesced notice and degraded paths (`tests/pi/restore.test.ts`, `tests/pi/discovery.test.ts`), and the
deferred relocation applied at the startup safe point (`tests/core/lifecycle/pending-moves.test.ts`).

### Not covered yet

| Gate or area | What is missing |
|---|---|
| Zero secret leakage in the durable state and the model-facing text | A dummy credential is proven absent from provisioning errors and manifests, hook environment and stdin, hook logs, the diagnostics report and renderer, the opt-in debug log, and captured snapshot/changeset trees (`tests/fixtures/secret-leak.test.ts`, `tests/core/observability/debug-log.test.ts`). What no test scans is the durable state itself — `registry.db` rows and journal payloads, the commit objects and messages on `refs/pi-workspaces/*` — or the completion/notification text the extension hands to the model, so a secret that reached those would not be caught |
| Session discovery is bounded but not cheap, and does not recreate workspaces | `discoverProjectSessions` runs once on `session_start`, imports non-destructively and reports collisions (`tests/core/session/discover.test.ts`, `tests/pi/discovery.test.ts`). It reads the header and a bounded tail per file but has no cap on the number of files, so a very large session directory costs one bounded pass per start. It never creates a workspace for a session whose recorded workspace is gone, and an ephemeral session with no discoverable session directory is skipped with the reason visible only in the panel's diagnostics (`V`) |
| Restore does not repair a missing workspace | The manager restores a closed workspace row after confirmation from its recorded revision (`tests/pi/restore.test.ts`, `tests/core/session/restore.test.ts`), and the ODD route restores an archived, missing or directory-gone workspace on demand before writing (`tests/core/odd-route.test.ts`). What no test drives is an on-demand restore triggered from a real Pi session |
| Cleanup of subagent worktrees against a real agent run | The cascade, the orphan rule, the fail-closed protections and the child removal all run in `tests/core/cleanup/children.test.ts` against real worktrees and a real registry. What no test drives is a real Gentle Shell delegation producing those children first |
| Reconciling from the panel or the tool in a real session | `candidate_changes` and the panel's pending-integrations group are covered against the fake host (`tests/pi/tool-reconcile.test.ts`, `tests/pi/tui/integrations.test.ts`); no test drives them inside a real Pi session |
| Real Pi and real Gentle Shell runtime | Every Pi-facing test uses the fake host in `tests/pi/fake.ts`; no test runs the real extension inside a real Pi session or against an installed Gentle Shell |
| Stochastic metrics (lost edits rate, conflict-detection precision, semantic test pass rate, time-to-verified-outcome, worker wall time, token overhead, notification latency, retained-workspace count) and the 1/2/4/8 worker sweep | Require repeated runs against pinned models; out of scope for the deterministic harness |
| Cross-platform behaviour | Tests run on Linux only |

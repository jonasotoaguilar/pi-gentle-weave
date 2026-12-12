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
| `tests/core/lifecycle/` | Create, recover/adopt, transitions, removal, eligibility |
| `tests/core/reconcile/` | Integration, preservation, recovery, retention, safe points, roles, notifications |
| `tests/core/session/`, `tests/core/odd/`, `tests/core/naming/` | Routing, ODD binding and identity, ODD parsing, names and layout |
| `tests/core/cleanup/`, `tests/core/provision/`, `tests/core/hooks/`, `tests/core/indexadapter/` | Cleanup preview/execute, provisioning, hooks, optional index adapter |
| `tests/core/adapter/`, `tests/core/roles/`, `tests/core/prompt/` | Adapter capabilities, classification, interception, continuation, prompt blocks |
| `tests/core/diagnostics/` | Diagnostic report and its rendering |
| `tests/pi/` | Extension wiring against a fake Pi host: guard, delegation, completion, commands, prompt injection, TUI |
| `tests/cli/` | Launcher argument parsing and process behaviour |
| `tests/fixtures/` | Reusable PRD section 13 fixture builders and one end-to-end test |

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
| Zero root checkout writes by supported workflows | `tests/pi/guard.test.ts`, `tests/pi/session-start.test.ts`, `tests/core/git/snapshot.test.ts`, `tests/core/git/changeset.test.ts`, `tests/fixtures/end-to-end.test.ts` |
| Zero verifier changes merged | `tests/core/reconcile/roles.test.ts`, `tests/core/reconcile/publication-regressions.test.ts` |
| Zero explorer worktrees on the supported read-only path | `tests/core/adapter/prepare.test.ts`, `tests/core/lifecycle/create.test.ts`, `tests/pi/delegation.test.ts` |
| Exact recovery after injected failures | `tests/core/reconcile/recovery.test.ts`, `tests/core/reconcile/publication-regressions.test.ts`, `tests/core/cleanup/execute.test.ts`, `tests/core/lifecycle/create.test.ts`, `tests/core/lifecycle/transitions.test.ts` |
| No automatic removal of manual or external empty workspaces | `tests/core/cleanup/preview.test.ts`, `tests/core/lifecycle/eligibility.test.ts`, `tests/fixtures/end-to-end.test.ts` |
| Zero session deletions during scoped cleanup | `tests/core/cleanup/execute.test.ts` |
| Zero removal of protected or unregistered workspaces | `tests/core/cleanup/preview.test.ts`, `tests/core/cleanup/execute.test.ts` |
| Correct three-state filtering and independent external discovery | `tests/pi/tui/filter.test.ts` |
| Lossless suspension and reactivation | `tests/core/lifecycle/transitions.test.ts` |
| Guarded individual removal | `tests/core/lifecycle/removal.test.ts`, `tests/pi/tui/keys.test.ts` |
| No silent wrong-workspace resume | `tests/core/session/routing.test.ts`, `tests/pi/session-start.test.ts` |
| No session loss on archive or relocation | `tests/core/lifecycle/removal.test.ts`, `tests/core/registry/registry.test.ts` |
| No automatic second ODD rename | `tests/core/naming/naming.test.ts`, `tests/core/session/binding.test.ts` |
| No automatic session identity overwrite, at most one automatic identity decision per session | `tests/core/session/identity.test.ts`, `tests/core/registry/registry.test.ts` |
| No additional model invocation for naming | `tests/core/session/identity.test.ts` (the title is derived, never generated) |
| No automatic deletion of unpublished work | `tests/core/lifecycle/removal.test.ts`, `tests/core/lifecycle/eligibility.test.ts` |
| No duplicate active writers per persistent workspace | `tests/core/registry/leases.test.ts`, `tests/pi/guard.test.ts`, `tests/pi/session-start.test.ts` |
| Role prompts preserve upstream rules and reflect runtime capabilities | `tests/core/prompt/prompt.test.ts`, `tests/pi/prompt.test.ts` |
| Clean deterministic cases preserve final contents and parent index | `tests/fixtures/end-to-end.test.ts`, `tests/core/reconcile/preservation.test.ts` |
| No first prompt executed in the primary checkout | `tests/cli/launch.test.ts`, `tests/pi/session-start.test.ts` |
| Deterministic performance measured without thresholds | `benchmarks/run.mjs` (`npm run bench`) |

Also covered as supporting behaviour: serialised simultaneous integrations
(`preservation.test.ts`), parent changes while a worker runs (`preservation.test.ts`), binary and
mode changes (`preservation.test.ts`), crash/restart during apply (`recovery.test.ts`), stale
verifier reporting (`notification.test.ts`), dependency reuse and private copies with the
shared-mutation refusal (`tests/core/provision/provision.test.ts`), and consistent index export and
incremental sync (`tests/core/indexadapter/indexadapter.test.ts`).

### Not covered yet

| Gate or area | What is missing |
|---|---|
| Zero secret leakage in fixtures | No test scans fixture repositories, hooks or logs for secrets. The only related assertion is that the diagnostics renderer never prints credentials or journal payloads (`tests/core/diagnostics/diagnostics.test.ts`) and that allowlist copies never leak content (`tests/core/provision/provision.test.ts`) |
| Complete project session discovery | The registry lists sessions per repository (`tests/core/registry/registry.test.ts`), but discovery of existing project sessions from Pi's session storage is neither implemented nor tested |
| Restoration of archived eligible provisional sessions | Archival retains identity, associations and the recovery revision (`tests/core/lifecycle/removal.test.ts`) and archived conversations stay discoverable (`tests/core/cleanup/archived.test.ts`); a restore flow back to an active workspace is not covered |
| Empty startup creates no worktrees (lazy routing) | Lazy first-prompt routing is not supported on Pi 1.10, so the launcher creates eagerly. Only "a session that starts in the primary checkout creates nothing" is covered (`tests/pi/session-start.test.ts`) |
| First-prompt routing and exactly-once delivery | Unsupported upstream; see [docs/compatibility.md](compatibility.md) |
| Real Pi and real Gentle Shell runtime | Every Pi-facing test uses the fake host in `tests/pi/fake.ts`; no test runs the real extension inside a real Pi session or against an installed Gentle Shell |
| Configuration flags that are parsed but not honored (`debug`, `naming.renameBranchOnIdentify`, `relocation.deferred`) | Documented as inert in [docs/configuration.md](configuration.md); no test asserts an effect because none exists |
| Settings resolution (`piWorkspaces` layers) | `src/pi/config.ts` (`resolveConfig`) has no automated test; the documented defaults are the values in `src/core/config.ts` |
| Stochastic metrics (lost edits rate, conflict-detection precision, semantic test pass rate, time-to-verified-outcome, worker wall time, token overhead, notification latency, retained-workspace count) and the 1/2/4/8 worker sweep | Require repeated runs against pinned models; out of scope for the deterministic harness |
| Cross-platform behaviour | Tests run on Linux only |

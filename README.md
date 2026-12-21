# pi-workspaces

Workspace isolation for the [Pi](https://github.com/earendil-works/pi) coding agent.

Concurrent agents sharing one working directory invalidate each other's reads, overwrite edits and make
ownership of changes ambiguous. This extension protects the primary checkout, runs write-capable
worker agents in private Git worktrees, and reconciles their results back into the parent
workspace. Existing delegation tools (Gentle Shell) keep owning orchestration; this package owns the
workspace lifecycle.

## Requirements

- **gentle-pi is required.** Delegation (`subagent_run`, `subagent_continue`), the question and
  choice UI (`ask_user_question`, `ask_user_choice`) and the panel helpers (`gentle_design`,
  `gentle_guide`, `gentle_todo`) all come from it. Install it in Pi with
  `pi install npm:gentle-pi` (then restart Pi). The extension checks for gentle-pi before loading
  anything: when it is missing the whole plugin stays off (no commands, tools, shortcuts or hooks)
  and a warning at session start names that install command.
- **Gentle Shell's isolated home**: the `gentle-shell` launcher always loads its own copy of
  gentle-pi, so on first run the isolated home (`~/.gentle-shell/agent`) only needs companion
  packages. Pi's package commands are reached through the launcher: `gentle-shell install npm:<package>`,
  `gentle-shell remove ...`, `gentle-shell list`, `gentle-shell update ...` run Pi's own commands
  against that home (add `--link` before the subcommand to target your own `~/.pi/agent`,
  e.g. `gentle-shell --link install npm:pi-intercom`). In a plain Pi the same command is
  `pi install npm:<package>`.
- Install this extension (once published) with
  `pi install npm:@jonasotoaguilar/pi-workspaces`, or in Gentle Shell's isolated home with
  `gentle-shell install npm:@jonasotoaguilar/pi-workspaces`; without gentle-pi it stays disabled
  as described above.

> **Status: pre-release, not published.** No version is on npm yet, no compatibility or benchmark
> result about a real runtime is claimed, and every Pi-facing test runs against a fake host. See
> [docs/compatibility.md](docs/compatibility.md) for the capability matrix and the limits of this
> build.

## What it does

- Keeps the primary checkout protected: write-family tools are blocked there and no workspace is
  created for a session that starts in it.
- Gives each Worker agent an independent worktree initialized from the parent's current state and
  rewrites prompt mentions of the parent or primary worktree path to that isolated worktree, so
  the worker's absolute paths match its injected `workspace_root`; Verify and Explore are left
  untouched, with no plugin worktree, delegation record or guard.
- Captures each worker's delta as a changeset on a private ref and integrates it with a journaled
  three-way reconciliation that stages content without ever committing.
- Holds one writer lease per workspace, fenced by a monotonic generation.
- Keeps a skill registry at `<pi config root>/skills/skills.json` — `~/.pi` in a normal Pi, or
  `~/.gentle-shell` when Gentle Shell runs Pi isolated (`PI_CODING_AGENT_DIR=~/.gentle-shell/agent`);
  override with `PI_WORKSPACES_SKILLS_FILE` — keyed by each skill's resolved `SKILL.md` path: `name`, `enabled`, `available`, `path`, and
  `hooks` (`enabled`, `prompt`, `pretool`, `posttool`). Every `before_agent_start` with a
  host-supplied skill list refreshes it: a skill Pi currently loads is `available: true`, one no
  longer detected stays recorded with `available: false` (entries are never deleted), and a
  same-name collision records both with only the winner Pi loaded as available. Project skills in
  `<cwd>/.pi/skills` and `<cwd>/.agents/skills` go to `<cwd>/<config dir>/skills/skills.json`
  (`.pi` normally, `.gentle-shell` under Gentle Shell's isolated Pi); everything
  else (user `.pi`/`.agents` skills, packages) goes to the global file, and a missing global file
  is seeded read-only from a legacy `~/.agents/hooks.json`. A project registry entry may also override
  `enabled` for the same skill path; the project value wins over the global one for that cwd (both
  context filtering and hooks). A skill's own `hooks/triggers.json` uses the same complete hooks
  object shape as its registry entry (`enabled`, `prompt`, `pretool`, `posttool`); older flat
  tool-rule manifests stay readable. It only feeds its entry and updates are additive (user hooks,
  manual values, unknown keys and disabled flags survive, no duplicates). `enabled: false` removes the skill from the agent
  context (`systemPromptOptions.skills`) and turns its hooks off; `hooks.enabled: false` turns only
  its hooks off (as a bare project override `{ name, path, hooks: { enabled } }` it turns them off
  for that cwd only, the skill staying visible); `available: false` turns its hooks off automatically. `pretool` refuses the
  matching tool call once pointing at the skill (as the tool's own block error), `readFirst` refuses every call to a named tool until that skill's `SKILL.md` was read in the session, `posttool` steers a
  reminder after the tool, and `prompt` matches the user's prompt; `prompt` and `posttool`
  activations also show apart in the TUI as a `Skill hook · <trigger> · <skill>` block. Delegated child sessions run the non-prompt skill hooks (`pretool` block-once, read-settling, `posttool` steering) even when Pi's skills catalog is hidden by Gentle Shell (`systemPromptOptions.skills` emptied): the trigger set is built from the host list when present and from the parent's existing registry documents read-only — the global registry plus the parent workspace's project registry (resolved via the child workspace's parent record, falling back to the repository primary path, never the child's own cwd project registry) — deriving manifests from the registry (falling back to a skill's on-disk `hooks/triggers.json` only when it has no registry entry). Prompt-phase hooks (`prompt` matching and `/skill:` settling) are disabled in children, because child messages come from the parent agent, not the user. Children never refresh or write registries — registry refresh/writes and workspace routing/guards stay primary-only; piWorkspaces-disabled sessions skip the triggers entirely. Both still sync existing superseded entries' `enabled` flags to the toggle (never creating a registry file when none exists); the chained-PR compatibility filter hides the superseded skills by name in children too (always while our `pr-strategy` skill is present — no flip; `gh stack` is optional extra compatibility, not a requirement), and hidden skills never fire triggers in children, computed over host and registry names combined.
- Ships the codemode-exposed `pr_publish` tool and its `pr-strategy` skill for chained/stacked PRs:
  call it from codemode as `tools.pr_publish`; one call turns a branch of conventional commits into
  layer branches at cumulative SHAs, builds the chain with `gh stack` when available and falls back to plain `gh` (stacked to the default branch,
  or a draft tracker for a feature-branch chain), reports the backend directly (`backend: gh stack` or `backend: gh`), opens PRs ready for review with draft fallback and
  silent best-effort type labels (`feat`/`perf` → `enhancement`, `fix` → `bug`, `docs` →
  `documentation`), and writes per-layer PR bodies in a second pass (commit description reflowed
  to full-width paragraphs, Chain Context with `#PR` tags and 📍 diagram, then the repository checklist
  sections at the very end with `Type` auto-marked from the commit types; `checks` is mandatory when
  the repo template has checklist sections and the refusal lists the exact items). The same tool's
  `single-pr` strategy publishes any branch as one PR (mandatory `body`, body assembled from the
  repository template or generic fallback; a single commit uses its subject as title, several
  commits derive the title from the branch; no commit rewriting). Always-active bash guards require every
  `git commit` to carry a conventional subject, `What and why:` / `How it was tested:` body
  sections written one paragraph per line (no hard-wrapped prose) and a `Risk:` trailer, accept the
  message via `-m`, `-F <path>` or a quoted-heredoc `-F -`, and require every `gh pr create` to carry
  a conventional `--title`/`-t`; their errors list every violation together with the final format. While this skill is
  loaded, the superseded `gentle-ai-chained-pr` and
  `gentle-ai-branch-pr` always stay out of the agent context by name: their host entries are marked
  `disableModelInvocation` (so Pi omits them from `<available_skills>` and Gentle Shell's
  effective-skills block drops its on-disk duplicates), their registry entries are set to
  `enabled: false` regardless of their paths (and restored to `enabled: true` once our skill
  is gone), and their triggers are muted. `gh stack` is optional extra compatibility, not a requirement: when it is missing, the
  chain strategies publish with plain `gh` (the output reports `backend: gh`) and our
  `pr-strategy` skill is never hidden for that reason — there is no flip; `/skill:` still
  works and Gentle Shell itself is never modified.
- Reminds once per session when a `bash` `git commit` exceeds 400 authored changed lines (added +
  deleted, lock files excluded), in English with the 400/800 limits; it never blocks, and the reset
  happens only on `session_compact`.
- Provides a two-pane `/workspace` manager (`alt+e`) with project cards, ODD/candidate tabs, tag
  filters, fuzzy search, `/files` inspection (`Enter`) and `/odd` opening (`o`), plus cleanup/close
  and session actions; `/files` (`alt+p`) and `/odd` (`alt+o`) open their own panels.
- Restores an archived workspace from its recorded recovery revision and preserved branch, keeping
  its identity, ODD metadata and conversation associations (`restoreArchivedWorkspace`).
- Discovers the Pi sessions already recorded for the project and imports them non-destructively:
  session files are only read, an existing record is never overwritten, and a failed import leaves
  the registry unchanged (`discoverProjectSessions`).
- Keeps an opt-in, bounded and payload-free debug log of lifecycle events (`piWorkspaces.debug`).
- Provisions root, ODD and worker worktrees on creation: ignored `.env` and `.env.*` files are copied
  privately by default and `node_modules` is reused as a real directory of entry symlinks into the
  source tree (the primary checkout for root/ODD workspaces, the parent for worker children). Reuse
  is validated and falls back automatically to a reflink clone and then a private copy instead of
  failing creation; the platform marker is written only in the new worktree's `node_modules`.
- Advises on the written content agents produce (comments, docstrings, UI/TUI copy, CLI text, tool
  docs): a preventive `content-quality` skill with one comments reference, and
  non-blocking feedback steered once per successful write-family tool call from the `tool_result`
  handler (10-rule catalog, change-only evaluation, session suppression, per-call and per-session
  caps, fail-open, no model calls; the feedback hooks are **off by default** — turn them on
  per repository with `/content-quality` (no args opens the `Content quality` selector panel, like `/odd-tracked`; `enter` writes the per-repo marker in the common git `info/exclude`, shared by linked worktrees, `d` stores the user-wide default, `x` clears the marker; or direct `on`/`off`/`reset`/`global on|off`/`status` modes)
  or with config `contentQuality.enabled`,
  while the skill and `comments_audit` always work), plus a codemode `comments_audit` tool that sweeps the
  whole repo into a dated, commit-stamped `.pi/comments/audit.md` report with per-file
  comment density and returns only a short summary. Configure with
  `piWorkspaces.contentQuality`; see [Content Quality](docs/features/content-quality/README.md).

The full specification is in [PRD.md](PRD.md).

## Requirements

- Node.js >= 22.19 (the extension is loaded as TypeScript, without a build step)
- Git
- Pi (`@earendil-works/pi-coding-agent`) 1.10.x, installed as a peer dependency
- Gentle Shell 5.3.0 when you want delegation isolation (the only implemented delegation adapter)
- Linux first; other platforms are not validated

## Install

The package is not published yet. Once it is on npm:

```bash
pi install npm:@jonasotoaguilar/pi-workspaces
```

That registers the extensions with Pi. There is no launcher and no `bin`: the package ships
`extensions/pi-workspaces.ts`, `extensions/files.ts`, `extensions/odd.ts`,
`extensions/chained-pr.ts`, the `skills/` directory and a single `lib/` directory, and Pi loads the
entry points directly.

## Quick start

Run `pi` in the repository you want to work in. If you start in the primary checkout, the session
stays unbound: prompts run there, nothing is created and write-family tools are blocked. Writing an
ODD under `odd/tasks/` creates or reuses that ODD's workspace, named from the ODD (branch
`<type>/<slug>`, `feat` by default and inferred from the ODD title/heading), and moves the
session there when the turn ends.

`/workspace` is the manager command, also bound to `alt+e`; every workspace action is a key in its
panel. The panel shows the worktrees of the project you are in by name, each with its live agent
state (`working`, `blocked`, `idle`); `A` shows every project of the registry as one card each.
`/files` (also `alt+p`) opens the changes panel to review the primary checkout or a principal/root
worktree (worker child candidates are never listed in its scope picker; they are inspected directly
from the `/workspace` candidates tab, which opens the child picker), annotate paths and insert them
into the editor; its search splits on spaces as fzf-style AND terms. `/odd` (also `alt+o`) opens the ODD reader over every worktree, with fixed header data
for the focused document (tasks done/total, specs, log requests), done/pending task markers, the
workspace where the ODD was born or worked, and space-separated AND search. Creating an ODD
worktree prints its own notice block with the path and branch where the work belongs.

Only workers are isolated into their own child worktree and managed by the plugin. Verify is outside
that machinery just like Explore: its launch, delegation row, guard, completion and continuation are
left untouched, and a `workspace_root` such as a worker's isolated worktree passes through unchanged.
Verifying a worker result before integrating it is the orchestrator's guidance, not an order enforced
by the plugin.

There is no worktree tool: nothing is created by asking for a worktree, and `git worktree add` is
never needed. A worktree that appears some other way is adopted in place — registered, announced and
readable — while the session's home stays where it is until it writes there.

Workspaces live under one hidden directory per project, apart from the checkout itself:

| Kind | Path |
|---|---|
| Root (manual name or ODD slug) | `<parent>/.pi-worktrees/<project>/<slug>-<short-id>` |
| Worker child | `<parent>/.pi-worktrees/<project>/.workers/<id>` |

Provisioning defaults are `provisioning.allowlist: [".env", ".env.*"]` and
`provisioning.nodeModules: "symlink"`; see [docs/configuration.md](docs/configuration.md#provisioning)
for validation, fallback and explicit `clone` / `private` modes.

## Command

Each command opens its own panel; every workspace and conversation action is a key inside it.

| Command | What it does |
|---|---|
| `/workspace` (also `alt+e`) | Opens the manager for the current project: its worktrees on the left; the focused one on the right with its facts, conversations and a `candidates` tab shown only when candidates exist. With both lists, `Sessions (n) │ candidates (n)` are tabs: `Tab` (or `←`/`→`) switches between them and only the active list is shown; candidate rows show their recorded task label (falling back to the child id) and fill the available list height with scroll hints when they overflow. `A` all projects / this project · `C` cleanup · `/` search (space-separated fuzzy AND terms) · `Enter` opens the focused worktree row (including the primary checkout) or a candidate directly in `/files`; on a closed row it restores after confirmation · `Tab`/`→` enters the conversations pane, where Enter resumes (hidden and disabled, as a silent no-op, while another session is active in that workspace; only delete stays available) · `I` integrate / `X` discard a candidate (both confirm) · `X` close a worktree or delete a conversation (close is hidden while a session works there; cleanup skips those worktrees even in force and exits without confirmation when nothing is left). The legend uses lowercase theme-colored words with `⇄ altern` first and no navigation-arrow token (`Tab` and the arrows stay compatible accelerators); the status filter defaults to `in progress` and cycles `in progress → finished → unfinished → all`, showing all three tag counts under `all` (a closed worktree with pending tasks is `unfinished` in the error color; closed+finished stays `finished`); a closed worktree's detail shows the aligned `close` fact row with warning-role value `worktree path removed (enter to restores)`; the scope header keeps its place and `esc` its column, errors, notices and confirmation summaries show on one reserved row under it (blank when idle), and the footer keeps keys and menus. Restoring asks first and every confirmation is a short single-line summary; the panel never changes height. |
| `/files` (also `alt+p`) | Opens the changes panel for the primary checkout or a principal/root worktree (worker child candidates are never listed here; `/workspace` candidate Enter opens their picker directly): browse files, preview changes, annotate, insert the chosen paths into the editor and open one in `$EDITOR`; spaces split the search into AND terms (`README md`). `/files <arg>` rejects any argument with `Unknown option`. |
| `/odd` (also `alt+o`) | Opens the ODD reader across every worktree of the project: fixed header data for the focused document (`tasks x/n · specs n · log n`), done/pending task row markers, origin workspace label instead of a flat `main`, and space-separated AND search; close and reopen to refresh. |
| `/skills` | Opens the skill registry as a bottom section in Pi's input slot (the editor is replaced while it is open), framed with theme tokens: `╭─ Skills … esc ─╮`. It lists the `available` skills from the global (`<pi config root>/skills/skills.json`: `~/.pi`, or `~/.gentle-shell` under Gentle Shell's isolated Pi) and project (`<cwd>/.pi/skills/skills.json`, or `<cwd>/.gentle-shell/skills/skills.json` there) registries, one row per skill with a `global` / `project` scope tag, `disabled` / `hooks off` markers and a `project` override marker when one applies. `↑↓ navigate`, `enter` opens the detail (scope, effective `enabled` state with both scope values, skill path, and a `hooks` subsection with only the `prompt` / `pretool` / `posttool` totals), `esc` goes back to the list and closes from it. In the detail `g` toggles the global entry's `enabled`, `p` writes/toggles the project override in the project registry (`<cwd>/.pi/skills/skills.json`, or `<cwd>/.gentle-shell/skills/skills.json` under Gentle Shell; only `{ name, path, enabled }` when minimal; the project value wins for that cwd), `h` (or `t`) toggles only the owning entry's hooks, `o` writes/toggles the project hooks override in the project registry (only `{ name, path, hooks: { enabled } }` when minimal; the project value wins for that cwd, so the skill stays in context and its hooks simply do not fire here), and `enter` opens a separate scrollable hooks view listing the configured rules read-only (no hook editing or creation; `esc` returns to the detail). `available` is automatic and cannot be changed from the panel. |
| `/odd-tracked` | Opens a selector in Pi's input slot (`╭─ ODD versioning … esc ─╮`, framed like `/skills`) showing whether `odd/` is versioned here — `versioning: on`, `versioning: off (disabled for this repository)`, or `versioning: never (ignored by gitignore)` when a project `.gitignore` or global excludes file ignores `odd/` (that policy is named and never edited) — with `Enable odd versioning for this repository` / `Disable odd versioning for this repository` below (`↑↓`/`j`/`k`, `enter` applies, `esc`/`ctrl+c` cancels). Disable records one marked `/odd/` rule in the common `info/exclude` (resolved through Git, so linked worktrees share it) and untracks tracked `odd/` files, leaving them on disk; Enable removes only that marked rule and stages regular files under `odd/` (never symlinks, and it refuses while a shared `odd/tasks` symlink would be exposed). `/odd-tracked on|off` applies directly without the panel. |
| `/pr-strategy` | Opens a selector in Pi's input slot (`╭─ PR strategy … esc ─╮`, framed like `/odd-tracked`) showing the active `pr_publish` strategy mode — `mode: ask` (default), `single-pr`, `stacked-main` or `feature-main`, with the active mode marked — plus a source line (`source: project override · global: <mode>`, `source: global default`, or `source: built-in default`) (`↑↓`/`j`/`k` moves, `enter` sets the repo override, `d` sets the user-wide default, `x` clears the repo override, `esc`/`ctrl+c` cancels). The repo override persists per repository in the git common dir; a repository without one inherits the user-wide default (`<agent dir>/pi-workspaces-pr-strategy.json`, `PI_WORKSPACES_PR_STRATEGY_FILE` overrides the path), and with neither the mode is `ask`. The mode is injected into every turn (`mode active: <mode>`), and the tool refuses a strategy it forbids. `/pr-strategy <mode>` sets the repo override directly, `/pr-strategy global <mode>` sets the user-wide default, `/pr-strategy reset` drops the repo override; an unknown mode errors naming the valid modes. The command works with or without `gh stack`. The shipped skill's `hooks/triggers.json` gates `pr_publish` with `readFirst`: the tool is blocked until `skills/pr-strategy/SKILL.md` was read in the session. |

`Enter` on a closed workspace row restores it after a short confirmation, and the extension imports
existing started Pi sessions non-destructively once per start, with a single notice only when
something was actually imported or skipped. A session that never started (header-only or
notice-only) is never created, saved or listed, and workspace/session times are Pi's own last
activity timestamps rather than registry creation or import time. The primary-checkout write guard
blocks versioned targets on the principal branch and allows writes whose targets are all
gitignored. See [docs/architecture.md](docs/architecture.md) and the "Not covered yet" table in
[docs/testing.md](docs/testing.md).

## Known limitations

- **No first-prompt routing.** A session that starts in the primary checkout stays unbound and
  read-only for write-family tools until it writes an ODD, which creates or reuses that ODD's
  workspace and moves the session there when the turn settles.
- **Restore only revives archived workspaces.** A workspace whose directory is gone is refused by the
  core (`not-archived`) and the manager reports that reason instead of repairing the record. Session
  discovery never creates a workspace for a session whose recorded workspace is gone: that session is
  classified `missing-workspace` and keeps its association.
- **No real-runtime validation yet.** Pi-facing behaviour is tested against a fake host, and no test
  runs against a real Gentle Shell installation.
- **The debug log is off by default.** With `piWorkspaces.debug: false` there is no log file at all;
  with `true` it keeps `debug.log` and one rotated `debug.log.1` of 64 KiB each and records only the
  documented identifier, path, status and timing fields.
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
| [docs/README.md](docs/README.md) | Documentation map: architecture (C4), glossary and feature docs |
| [PRD.md](PRD.md) | Product specification |
| [docs/design.md](docs/design.md) | How it behaves: features, flows and states, with diagrams |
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

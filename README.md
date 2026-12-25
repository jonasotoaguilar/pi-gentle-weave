<!-- Gentle Hub listing icon: <img src="docs/public/brand/icon-256.png" alt="pi-gentle-weave"> -->
<p align="center">
  <img src="docs/public/brand/icon-256.png" alt="pi-gentle-weave" width="96" height="96">
</p>

# pi-gentle-weave

The automatic development workflow for [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell)
and Pi: it weaves the whole loop — route and isolate work, run parallel workers in private
worktrees, review changes, enforce comment standards, govern skills, and publish single or chained
PRs — without changing how Gentle Shell works. No extra prompts are injected into your workflow and
nothing is manual: the routing, isolation, quality checks and publication hooks run behind the
scenes.

<img width="100%" alt="pi-gentle-weave demo: the invisible workflow — where it runs, what it can touch, how it is reviewed, how it ships" src="assets/video/weave-demo.gif">

> **Status: pre-release.** Install from the public repository until the npm release
> (`pi-gentle-weave`); every Pi-facing test currently runs against a fake host. See
> [docs/compatibility.md](docs/compatibility.md) for the capability matrix and the limits of this
> build.

## Requirements

- **gentle-pi is required.** Delegation (`subagent_run`, `subagent_continue`), the question/choice UI
  (`ask_user_question`, `ask_user_choice`) and the panel helpers (`gentle_design`, `gentle_guide`,
  `gentle_todo`) all come from it. Install it in Pi with `pi install npm:gentle-pi` (restart Pi
  afterwards). The extension checks for gentle-pi before loading anything: without it the whole
  plugin stays off — no commands, tools, shortcuts or hooks — and one warning at session start names
  that install command.
- **Gentle Shell's isolated home**: the `gentle-shell` launcher always loads its own copy of
  gentle-pi, so the isolated home (`~/.gentle-shell/agent`) only needs companion packages. Pi's
  package commands are reached through the launcher: `gentle-shell install npm:<package>`,
  `gentle-shell remove ...`, `gentle-shell list`, `gentle-shell update ...` run Pi's own commands
  against that home (`--link` before the subcommand targets your own `~/.pi/agent`, e.g.
  `gentle-shell --link install npm:pi-intercom`). In a plain Pi the same command is
  `pi install npm:<package>`.
- Node.js >= 22.19 and Git; Pi (`@earendil-works/pi-coding-agent`) 1.10.x as a peer dependency;
  Gentle Shell 5.3.0 for the delegation adapter; Linux first (other platforms not validated).

## Install

Install from the public repository (the npm package `pi-gentle-weave` follows soon):

```bash
# in Pi
pi install git:github.com/jonasotoaguilar/pi-gentle-weave

# in Gentle Shell's isolated home
gentle-shell install git:github.com/jonasotoaguilar/pi-gentle-weave
```

Once published on npm the same two commands are `pi install npm:pi-gentle-weave` and
`gentle-shell install npm:pi-gentle-weave`. The package ships the extension entry points under
`extensions/`, the `skills/` directory and a single `lib/` directory; Pi loads them directly (no build
step, no launcher).

## What it adds on top of Gentle Shell

Nothing in this package changes Gentle Shell: no agent or system prompt is rewritten, and Gentle
Shell's own skills, delegation and chained PRs keep working as they are. The one prompt addition is
one hidden custom message: the chained-PR extension delivers `assets/prompt/commit-message.md` (the
commit format) as one hidden custom message appended to the request transcript from
`context_with_system` on the first request of each session, after every `before_agent_start`
handler; no system prompt is rewritten, so base and Gentle Shell prompt bytes stay untouched.
Everything arrives through Pi hooks, Gentle Shell's delegation interception
and new codemode tools:

- **Commits and PRs built from the commits.** Every `git commit` must carry a conventional subject
  plus `What and why:`, `How it was tested:` and a `Risk:` trailer, so history is informative on its
  own; `pr_publish` then turns those commits into quality PRs — one PR or a chain, per-layer bodies
  written from the commit descriptions — in a single tool call and one turn.
- **Skill hooks for models that skip the skill.** A model that already reads the skill sees no
  change; a smaller model that would ignore it is refused once and forced to read it before the
  tool runs (`pretool`, `posttool`, `prompt`, `readFirst`).
- **Isolated workers for real parallelism.** The orchestrator delegates with `subagent_run` exactly
  as before; the plugin gives every managed worker its own child worktree born from a parent
  snapshot, so parallel workers never collide even when they edit the same file or symbol. When a
  worker finishes, the orchestrator integrates the delta into its checkout, continues the worker in
  the same isolated worktree, or discards it.
- **Content quality, an add-on Gentle Shell does not have.** Comment and docstring standards
  evaluated on agent writes. It ships off by default because it does change how workers write
  comments; enable it per repository or globally.

## The workflow it weaves

```mermaid
flowchart TD
  prompt[Prompt in the orchestrator session] --> edit[Orchestrator edits files]
  edit --> pw{Where is the write?}
  pw -- odd/tasks document --> route[pi-gentle-weave creates or reuses the ODD worktree and branch, redirects the write]
  pw -- primary checkout on its principal branch --> guard[pi-gentle-weave write guard refuses, naming the next step]
  pw -- worktree, or gitignored target --> applied[Write runs]
  route --> applied
  applied --> hooks[pi-gentle-weave hooks on tool calls: skill reminders and readFirst, comment feedback when enabled]
  hooks --> edit
  edit --> commit[Orchestrator runs git commit]
  commit --> commitGuard[pi-gentle-weave bash guard checks the message, refuses or lets git commit]
  commitGuard --> publish[Orchestrator calls pr_publish]
  publish --> pub[pi-gentle-weave publishes one PR or a chain]
  edit -. subagent_run worker .-> iso[pi-gentle-weave intercepts the launch: child worktree from a parent snapshot]
  iso --> worker[Worker edits in its child worktree]
  worker --> retain[Delta retained on a private ref as a candidate]
  retain --> decide{Orchestrator decides}
  decide -- integrate, never a commit --> edit
  decide -- continue in the same worktree --> worker
  decide -- discard --> edit
```

### 1. Automatic routing: ODD first

- **Write the ODD and you are already in a worktree.** Writing or editing `odd/tasks/<slug>.md`
  creates or reuses that ODD's worktree, named from the ODD with a conventional `<type>/<slug>`
  branch (`feat` default, inferred from the ODD title/heading), redirects the write there and asks
  the session to continue in that worktree. There is no worktree tool to call and no
  `git worktree add` in the route.

  ```mermaid
  sequenceDiagram
    participant S as Session
    participant E as pi-gentle-weave
    participant G as Git
    S->>E: write an ODD under odd/tasks
    E->>G: create or reuse the ODD worktree and its type/slug branch
    E->>E: redirect the write into that worktree
    E-->>S: continue the session in that worktree
  ```

- **No ODD yet?** A session that is not working an ODD stays in the primary checkout, off `main`.
  Only one live session at a time owns the shared checkout: when another session is already working
  there, the second one gets a worktree-only refusal for writes and branch switches, so it writes an
  ODD and continues in its own worktree instead of colliding. When the owner ends or leaves, the
  checkout returns to its principal branch with a normal switch. `/workspace` shows who owns it
  (`implementing` owner vs `exploring` sessions).
- **Protection** — write-family tools and detected bash writes are blocked in the primary checkout
  only while it has the principal branch checked out; worktrees are never blocked and delegated
  child sessions skip the guard. The ODD route works with or without Gentle Shell.

### 2. Visibility: panels for everything

- **`/workspace`** (also `alt+e`) — the manager: every worktree of the project by name with live
  agent state, the sessions each ODD carries, the `candidates` tab for retained worker changes
  (`I` integrate / `X` discard, both confirm), the scope `A` for every project, `C` cleanup, `/`
  fuzzy search, and close/restore actions. Tags say which ODDs are done (`finished`), closed with
  pending tasks (`unfinished`, in the error color) or `in progress`, with counts under `all`.
- **`/odd`** (also `alt+o`) — the ODD reader across every worktree: fixed header facts for the
  focused document (`tasks x/n · specs · log`), done/pending task markers, the workspace where the
  document was born or worked (instead of a flat `main`), styled Markdown on the right and AND
  search. Ready ODDs are visible at a glance from the task counters and tags.
- **`/files`** (also `alt+p`) — review the changes without leaving the terminal: every changed file
  with its added lines marked, a line-focused preview where `tab` marks fragments and `c` writes a
  comment, and one send that pastes the selected paths with their line-by-line notes as focused
  feedback (or opens `$EDITOR`). Worker-child candidates are opened directly from `/workspace`.
- **`/odd-tracked`** — for repositories that do not use ODD: keep `odd/` out of version control
  through a managed local `info/exclude` rule (shared by linked worktrees, never editing
  `.gitignore`), or enable it again when you do want it tracked.
- **`/skills`**, **`/content-quality`**, **`/pr-strategy`** — see below; **`/workspace-status`**
  reports diagnostics.

![The /workspace manager: every ODD workspace of every project with live state, tags (in progress, finished, unfinished) and counts under all](assets/screenshots/workspace-panel.png)

![The /odd reader: ODD documents across worktrees, with fixed header facts, task markers and the workspace where the document was born](assets/screenshots/odd-panel.jpg)

### 3. Skills you actually control

- **`/skills`** — one panel over the global and project skill registries
  (`<config root>/skills/skills.json` and the project file): each skill with its `global`/`project`
  scope tag, `disabled`/`hooks off` markers and project override marker. `enter` opens its detail
  (effective state, path, hooks totals) and a hooks view; `g` toggles it globally, `p` writes or
  toggles the project override (so all your skills live in one place and are active only where you
  need them), `h`/`o` toggle hooks globally or for the project.
- **Hooks, enforced for you.** Each skill may ship `hooks/triggers.json` (`enabled`, `prompt`,
  `pretool`, `posttool`, `readFirst`): the extension refuses a matching tool call once with a
  reminder to read the skill, steers reminders after tools or on prompts, and `readFirst` refuses a
  named tool (including codemode calls like `tools.comments_audit` and `tools.pr_publish`) until that
  skill's `SKILL.md` was read in the session — a model that used to skip the skill no longer can,
  and a model that already read it is unaffected. Skills are read whole through `read` only (bash
  reads are refused). Child sessions run the non-prompt hooks too, so delegated workers stay covered.
- **Compatibility** — while this package's `pr-strategy` skill is loaded, the superseded
  `gentle-ai-chained-pr` and `gentle-ai-branch-pr` skills are hidden from the agent context and
  their triggers muted, so PR work has one skill only.
- **Current limit** — the registry schema governs `enabled`, `available`, `path` and `hooks`; per-skill
  tool configuration is not part of the registry yet.

### 4. Content quality for your comments

- Inline comment and docstring standards evaluated on what agents write (10-rule catalog, change-only
  evaluation, session suppression, per-call and per-session caps, fail-open, no model calls), with
  non-blocking feedback steered once per successful write-family call. The feedback hooks are **off
  by default**: turn them on per repository with `/content-quality` (`enter` writes the per-repo
  marker in the common git `info/exclude`, `d` stores the user-wide default, `x` clears the
  override; or direct `on` / `off` / `reset` / `global on|off` / `status` modes) or with config
  `contentQuality.enabled`. The preventive `content-quality` skill and the codemode `comments_audit`
  tool (a dated, commit-stamped `.pi/comments/audit.md` report) always work.
- Worker delegations receive the `content-quality` skill while its hooks are active, so isolated
  workers follow the same comment standards as the orchestrator.

### 5. Isolated workers, integrated and verified

- Every delegated worker runs in its own worktree born from a snapshot of its parent (tracked,
  staged and unstaged content plus eligible untracked files), provisioned with allowlisted ignored
  files (`.env`/`.env.*` by default) and reusable `node_modules` (symlink farm, then reflink clone,
  then private copy). Two workers can edit the same file in parallel without stepping on each
  other; non-overlapping hunks integrate cleanly through the journaled three-way
  reconciliation and overlapping ones are reported as conflicts.
- Only `worker` is managed; `verify`, `explore`, review and judge agents are left exactly as the
  model wrote them. A finished worker's delta is captured on a private ref and reported to the
  parent, who reviews it with `candidate_changes` (codemode-only) or the `/workspace` candidates tab
  before integrating or discarding; integration never commits and nothing is merged automatically.
  Verifying an integrated result before continuing is the orchestrator's own focused step.

  ```mermaid
  sequenceDiagram
    participant P as Parent session
    participant E as pi-gentle-weave
    participant W as Worker child worktree
    P->>E: subagent_run (worker)
    E->>W: snapshot the parent and provision ignored files and node_modules
    P->>W: delegated task
    W-->>E: finished delta captured on a private ref
    E-->>P: candidate reported to the parent
    P->>E: candidate_changes: review, integrate or discard
    E->>E: journaled three-way reconciliation, overlapping hunks reported as conflicts
  ```

### 6. PRs from the first commit

- **Commits carry their own description.** The commit format lives in
  `assets/prompt/commit-message.md` and is delivered as one hidden custom message appended to the
  first request of each session from `context_with_system` (after every `before_agent_start`
  handler; no system prompt is mutated), so the format is in context from the first turn.
  Always-active bash guards require every `git commit` to
  have a conventional subject, `What and why:` / `How it was tested:` body sections written one
  paragraph per line and a `Risk:` trailer (accepted via `-m`, `-F <path>` or a quoted heredoc), and
  every `gh pr create` to carry a conventional title; violations are listed together with the format.
- **`pr_publish`** (codemode: `tools.pr_publish`) turns a branch into PRs in one turn using those
  commit descriptions: `single-pr` publishes the branch as one PR (mandatory body, template or
  fallback, type labels); a chain publishes stacked-to-main layers or a draft feature-branch tracker
  with per-layer PR bodies, Chain Context diagrams and the repository checklist, using `gh stack`
  when available and plain `gh` otherwise (the output names the backend). `strategy` is optional:
  when omitted, `pr_publish` resolves it from the active `/pr-strategy` mode (a chain mode
  publishes its chain for a proven candidate and `single-pr` for a proven non-candidate; unknown
  candidacy fails closed); in `ask` mode a proven candidate asks the user and passes the chosen
  strategy, while a proven non-candidate resolves `single-pr`.
- **`/pr-strategy`** chooses the mode — `ask` (default: asks on candidates, offering single PR and chain options),
  `single-pr`, `stacked-main` or `feature-main` (publish as a chain whenever the branch is a
  candidate: > 2 commits and > 400 authored changed lines). The repo override lives in the git common
  dir; repositories without one inherit the user-wide default (`<agent dir>/pi-workspaces-pr-strategy.json`),
  and with neither the mode is `ask`. Panel keys: `enter` sets the repo override, `d` sets the
  user-wide default, `x` clears the override; direct forms `/pr-strategy <mode>`,
  `/pr-strategy global <mode>` and `/pr-strategy reset`. The `pr-strategy` skill ships `readFirst`
  on `pr_publish`, so the tool is blocked until the skill was read in the session.

  ```mermaid
  flowchart LR
    commit[git commit] --> commitGuard{Conventional subject, What and why and How it was tested, Risk trailer}
    commitGuard -- invalid --> refused[Refused with the expected format]
    commitGuard -- valid --> publish["pr_publish (pr-strategy skill read first)"]
    publish --> single[single-pr]
    publish --> stack[stacked-to-main layers]
    publish --> tracker[feature-branch-chain: draft tracker plus layers]
    stack --> backend[gh stack when available, plain gh otherwise]
    tracker --> backend
  ```

## Command reference

| Command | What it does |
|---|---|
| `/workspace` (`alt+e`) | Manager over the project's worktrees and candidates: ODD/candidate tabs, tags (`in progress`/`finished`/`unfinished`/`all`), cleanup, search, close/restore, resume conversations, integrate/discard candidates, open `/files` on a row. |
| `/workspace-status` | Diagnostics report for the current state (registry, leases, requirements, content quality). |
| `/odd` (`alt+o`) | ODD reader across worktrees: tasks/specs/log facts, origin workspace, styled Markdown and AND search. |
| `/files` (`alt+p`) | Changes review: added-line marks, line fragments and comments, send paths with focused feedback, insert into the editor or open `$EDITOR`. |
| `/skills` | Skill registry panel and hooks view: global/project scopes, enable/disable, project and hooks overrides. |
| `/content-quality` | Content-quality hooks panel and direct modes: repo marker (`enter`), global default (`d`), clear override (`x`), `on`/`off`/`reset`/`global on|off`/`status`. |
| `/odd-tracked` | Toggle whether `odd/` is versioned here through the managed local `info/exclude` rule; direct `on`/`off` modes. |
| `/pr-strategy` | PR strategy panel and direct modes (`<mode>`, `global <mode>`, `reset`): repo override, user-wide default, built-in default, source line. |

`git worktree add` is never needed: a worktree that appears another way is adopted in place and
shown in the panels. Provisioning and every config key live in
[docs/configuration.md](docs/configuration.md).

## Workspace layout

| Kind | Path |
|---|---|
| Root (manual name or ODD slug) | `<parent>/.pi-worktrees/<project>/<slug>-<short-id>` |
| Worker child | `<parent>/.pi-worktrees/<project>/.workers/<id>` |

## Documentation

| Document | Purpose |
|---|---|
| [docs/README.md](docs/README.md) | Documentation map: architecture (C4), glossary and feature docs |
| [docs/features/skill-governance/README.md](docs/features/skill-governance/README.md) | Skills registry, panel, hooks (`pretool`/`posttool`/`prompt`/`readFirst`) and compatibility filtering |
| [docs/features/pr-publishing/README.md](docs/features/pr-publishing/README.md) | Commit guards, `pr_publish` strategies, `/pr-strategy` modes and chain backends |
| [docs/features/workspace-panels/README.md](docs/features/workspace-panels/README.md) | `/workspace`, `/files` and `/odd` panel contracts |
| [docs/features/odd-worktrees/README.md](docs/features/odd-worktrees/README.md) | ODD routing, worktree association, tags, `/odd-tracked` |
| [docs/features/isolated-delegation/README.md](docs/features/isolated-delegation/README.md) | Worker worktrees, retention, `candidate_changes`, continuation |
| [docs/features/workspace-lifecycle/README.md](docs/features/workspace-lifecycle/README.md) | Provisioning, claims, guard, close/restore/cleanup, merge cycle |
| [docs/features/content-quality/README.md](docs/features/content-quality/README.md) | Comment catalog, feedback hooks, `comments_audit` and the `content-quality` skill |
| [docs/design.md](docs/design.md) · [docs/architecture.md](docs/architecture.md) | Behavior and flows · module map, durable state and invariants |
| [docs/configuration.md](docs/configuration.md) · [docs/compatibility.md](docs/compatibility.md) | Every `piWorkspaces` setting · Pi / Gentle Shell capability matrix |
| [docs/authoring.md](docs/authoring.md) · [docs/testing.md](docs/testing.md) · [docs/releasing.md](docs/releasing.md) | Authoring tools/guards/skills · test layout · release process |
| [PRD.md](PRD.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) | Specification · workflow and commit conventions · reporting vulnerabilities |

### Name and identifiers

The product is **pi-gentle-weave**. Existing identifiers keep their names for compatibility with
stored state and configuration: the `piWorkspaces` settings key, `PI_WORKSPACES_*` environment
variables, the `~/.pi/workspaces` state directory, `refs/pi-workspaces/*` refs, the managed
`info/exclude` marker lines and the entry file `extensions/pi-workspaces.ts`.

## Development

```bash
npm ci
npm run lint        # Biome: lint + format check
npm run typecheck   # tsc --noEmit
npm test            # Vitest
npm run bench       # deterministic benchmark harness (prints a Markdown table)
```

## Known limitations

- **No first-prompt routing.** A session that starts in the primary checkout stays unbound until it
  writes an ODD, which creates or reuses that ODD's workspace and moves the session there.
- **Restore only revives archived workspaces.** A workspace whose directory is gone is refused by the
  core (`not-archived`) and the manager reports that reason instead of repairing the record.
- **No real-runtime validation yet.** Pi-facing behavior is tested against a fake host, and no test
  runs against a real Gentle Shell installation.
- **The debug log is off by default.** With `piWorkspaces.debug: false` there is no log file; with
  `true` it keeps `debug.log` and one rotated `debug.log.1` of 64 KiB each with identifier, path,
  status and timing fields only.
- **PID-reuse detection is Linux-only.** The lease and lock owner marker comes from `/proc`; other
  platforms fall back to a plain pid check.
- **No notification hook before delivery.** Integration results are reported through a correlated
  message after the fact, and execution status is reported separately from integration status.
- **Per-skill tools are not configurable yet.** The skill registry governs availability, enabled
  flags and hooks; a per-skill tool allowlist is not part of `skills.json`.

## License

[MIT](LICENSE)

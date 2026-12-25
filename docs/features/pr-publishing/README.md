---
title: PR publishing — README
owner: TBD
sources:
  - extensions/chained-pr.ts
  - assets/prompt/commit-message.md
  - lib/prompt/commit-message.ts
  - lib/chained-pr/**
  - lib/commands.ts
  - skills/pr-strategy/**
verified: 3ade463
status: current
---

# PR publishing

PR work starts at the first commit: guards keep commit messages and PR titles informative, the
`pr_publish` codemode tool builds and publishes PRs from those commits, and `/pr-strategy` decides
whether it asks, publishes a single PR or publishes a chain.

## Components

```mermaid
flowchart LR
  Commit["git commit guard<br/>(bash tool_call)"] --> History["Conventional commits<br/>with What and why / How it was tested / Risk"]
  History --> Tool["pr_publish tool<br/>(extensions/chained-pr.ts)"]
  Mode["/pr-strategy<br/>repo override > user-wide default > ask"] --> Tool
  Skill["skills/pr-strategy<br/>readFirst gate + mode line"] --> Tool
  Tool --> Gh["gh stack or plain gh"]
```

| Module | Responsibility |
|---|---|
| `extensions/chained-pr.ts` | Registers `pr_publish`, the commit-format prompt reminder (`context_with_system`), the commit/`gh pr create` bash guards, the `readFirst`-related `mode active` read-result hook and the `mode` enforcement. |
| `assets/prompt/commit-message.md` | The commit-format prompt: a `## Commit message` section heading with the format template (`type(scope): description`, `What and why:`, `How it was tested:`, `Risk: <risk>`). Delivered as one hidden custom message appended to the first request of each session from `context_with_system` (after all `before_agent_start` handlers); no system prompt is mutated, and the persisted copy (placed back after the message it followed) makes it unique per session. |
| `lib/chained-pr/pr-strategy-mode.ts` | Mode types, repo override file in the git common dir, user-wide default file under the Pi agent dir, resolution and refusal rules (`strategyRefusalForMode`, `isChainCandidate`). |
| `lib/chained-pr/body.ts` and sibling modules | PR body assembly from the repository template (or generic fallback), checklist extraction, Chain Context rendering and type labels. |
| `lib/commands.ts` (`/pr-strategy`) | Selector panel and direct args: `<mode>`, `global <mode>`, `reset`, `status` reporting. |
| `skills/pr-strategy/` | The `pr-strategy` skill (modes, publish contract, merge and rebase references) with `hooks/triggers.json`. |

## Commit and PR title guards

The commit format (`assets/prompt/commit-message.md`) is delivered as one hidden custom message
(`pi-gentle-weave.commit-message`) appended to the first request of each session from
`context_with_system` (after all `before_agent_start` handlers) — no system prompt is mutated, so
the base and Gentle Shell prompts stay byte-for-byte untouched. The first request also saves it (`sendMessage`, `triggerTurn: false`);
the persisted copy is placed back after the message it followed on later requests, so it appears
once per session and the prompt prefix stays append-only. Always-active bash guards run before the command executes:

- `git commit` must carry a conventional subject (`type(scope)?: description`, allowed types `build`,
  `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`, optional `!`) and
  a body with non-empty `What and why:` and `How it was tested:` sections, each paragraph written on one
  line (no hard-wrapped prose), plus a trailing `Risk:` line in the final paragraph (`Risk: none` or
  `Risk: item N (reason)`). The message is accepted via `-m`, `-F <path>` or a quoted heredoc
  (`-F -`); every violation is reported together with the required format.
- `gh pr create` must carry a conventional `--title`/`-t`.

Violations block the call without running it; nothing is rewritten. Commits over 400 authored changed
lines get a non-blocking reminder (400/800 limits, reset on `session_compact`).

## `pr_publish`

Invoked from codemode as `await tools.pr_publish({...})` with
`{ branch, strategy?, body?, checks, issue?, base?, workspace? }`. `strategy` is optional: when
omitted, the tool resolves it from the active `/pr-strategy` mode after the effective cwd —
`single-pr` mode → `single-pr`; `stacked-main` → `stacked-to-main` for a proven chain candidate
else `single-pr`; `feature-main` → `feature-branch-chain` for a proven candidate else `single-pr`;
`ask` mode resolves `single-pr` for a proven non-candidate and asks the caller to choose with
the user (then pass one of the three) for a proven candidate. Unknown candidacy in a mode that
must resolve fails closed before any mutation. Body rules apply to the
resolved strategy:

| Strategy | Effect |
|---|---|
| `single-pr` | Publishes the branch as one PR. `body` is mandatory: two non-empty strings `[whatAndWhy, tested]`. A single commit uses its subject as title; several commits derive the title from the branch; no commit rewriting. |
| `stacked-to-main` | One layer branch/PR per commit down to the default branch (or `base`); layers land on the default branch. `body` is ignored; the last PR carries the issue. |
| `feature-branch-chain` | Creates a draft tracker PR carrying the issue and the whole-chain body, with one layer PR per commit stacked on it. `body` is mandatory and becomes the tracker's What and why / How it was tested. |

- PR bodies are assembled from the repository's PR template (or a generic fallback), and `checks`
  is mandatory on every call: only items that passed are passed by their exact text, or `[]` when
  none passed or the repository PR template has no checklist sections. The line injected when the
  pr-strategy skill is read lists the exact items (or says to pass `[]`), and a refusal lists the
  available items. Per-layer bodies put the commit description in
  full-width paragraphs, a Chain Context section (`#PR` tags and diagram) and the repository checklist
  at the end, with the `Type` checkbox marked from the commit types. Type labels are best-effort
  (`feat`/`perf` → `enhancement`, `fix` → `bug`, `docs` → `documentation`).
- Chains publish with `gh stack` when it is installed on the system, otherwise with plain `gh`
  (exit 9 falls back). The output names the backend used (`backend: gh stack` or `backend: gh`); the
  tool is available either way.
- A provided `workspace` must be a worktree of the session repository; candidacy and publishing run
  from that path, while the mode lookup stays per repository (git common dir). Chain strategies are
  refused on non-candidates and on unproven candidacy; non-conventional or merge commits are refused.

## `/pr-strategy` modes and storage

| Mode | Behaviour |
|---|---|
| `ask` (default) | Offers single PR and chain options to the user. |
| `single-pr` | Always publishes `single-pr`, even for a chain candidate. |
| `stacked-main` | Chain candidate → `stacked-to-main`; otherwise `single-pr`. |
| `feature-main` | Chain candidate → `feature-branch-chain`; otherwise `single-pr`. |

- **Candidate:** more than 2 commits since base **and** more than 400 authored changed lines
  (lockfiles excluded).
- **Resolution:** repository override in `<git common dir>/pi-workspaces-pr-strategy.json`, else the
  user-wide default in `<agent dir>/pi-workspaces-pr-strategy.json` (`PI_WORKSPACES_PR_STRATEGY_FILE`
  overrides that path), else the built-in `ask`. Reads never throw; malformed files fall through.
  Writes throw on unknown modes or unusable paths.
- **Panel and command:** `/pr-strategy` shows `mode:` plus a `source:` line (`source: project
  override · global: <mode>`, `source: global default`, `source: built-in default`); `↑↓`/`j`/`k`
  move, `enter` sets the repo override, `d` stores the selected mode as the user-wide default, `x`
  clears the repo override, `esc`/`ctrl+c` cancel. Direct args: `/pr-strategy <mode>`,
  `/pr-strategy global <mode>`, `/pr-strategy reset`; an unknown argument is a usage error naming the
  valid modes and writing nothing. `/pr-strategy` without a custom UI reports the active mode.

  ![The /pr-strategy panel: mode feature-main, source project override with global ask, and the four modes with Ask selected](../../../assets/screenshots/pr-strategy-panel.png)
- **Enforcement:** for an explicit strategy, `pr_publish` calls `strategyRefusalForMode(mode, strategy[, candidacy])` before any
  mutation, refusing a strategy the mode forbids (or an unproven candidate for chain strategies); an
  omitted strategy is resolved from the mode (and proven candidacy, in chain modes) by the tool itself. The
  mode is also enforced when reading the skill: the `pr-strategy` skill's `SKILL.md` read result gets a
  `mode active: <mode>` line appended (one per read; references are not affected).

## Skill gate and compatibility

- `skills/pr-strategy/hooks/triggers.json` ships `pretool` rules on `gh pr create`, `gh pr edit`,
  `gh pr ready`, `gh pr merge`, `gh stack init`, `gh stack submit`, `gh stack rebase`, `gh stack merge`
  and `gh stack unstack`, plus `readFirst: ["pr_publish"]`: the tool is blocked until
  `skills/pr-strategy/SKILL.md` was read in the session, and a `pretool` match refuses the first
  matching gh call with a pointer to the skill.
- While our `pr-strategy` skill is present (always, no flip), the superseded
  `gentle-ai-chained-pr` and `gentle-ai-branch-pr` skills are hidden, disabled and muted so PR work
  has one skill only (see [skill governance](../skill-governance/README.md)).
- `gh stack` is optional compatibility, never a requirement: without it chains publish with plain `gh`
  and `pr-strategy` stays visible.

## Merge and rebase guidance

`skills/pr-strategy` holds the merge and rebase-fix references the agent follows after publishing;
this document describes the mechanism, the skill owns the procedure.

## Limits

- Publication is the tool's job; fixes on a published PR are ordinary commits pushed with `git`/`gh`.
- The commit guards parse the bash command text; commits made outside the guarded host call are not
  inspected.

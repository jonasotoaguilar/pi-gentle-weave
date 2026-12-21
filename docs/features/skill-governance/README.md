---
title: Skill governance — README
owner: TBD
sources:
  - lib/skills/**
  - extensions/pi-workspaces.ts
  - skills/content-quality/hooks/triggers.json
  - skills/pr-strategy/hooks/triggers.json
verified: a0ecf87
status: current
---

# Skill governance

The skill layer keeps one registry per machine and per project, gives the user a panel to decide
which skills are active where, and enforces the hook manifests a skill ships so the model cannot skip
a skill that is required for a command.

## Components

```mermaid
flowchart LR
  Host["Pi host skill list<br/>(before_agent_start)"] --> Registry["updateSkillRegistries<br/>global + project skills.json"]
  Panel["/skills panel<br/>(lib/skills/skills-panel.ts)"] --> Registry
  Registry --> Triggers["skill-triggers index"]
  Manifest["skills/*/hooks/triggers.json"] --> Triggers
  Triggers --> Hooks["extensions/pi-workspaces.ts<br/>tool_call / tool_result / prompt / read"]
  Triggers --> Guard["skill read guard<br/>(read tool only)"]
```

| Module | Responsibility |
|---|---|
| `lib/skills/skill-registry.ts` | Parse and merge the global and project registry documents (`name`, `enabled`, `available`, `path`, `hooks: { enabled, prompt, pretool, posttool, readFirst }`), seed from the legacy file, normalize and preserve user values. |
| `lib/skills/skill-triggers.ts` | Parse `hooks/triggers.json` manifests, build the per-session trigger index, match bash/read/write/edit/prompt rules, settle skills, and find pending `readFirst` tools. |
| `lib/skills/skill-files.ts` | Resolve a `SKILL.md` identity (owner/path), strip `offset`/`limit` on skill reads and refuse bash reads of skill files. |
| `lib/skills/skills-panel.ts`, `lib/skills/skills-command.ts` | The `/skills` input-slot panel: list, detail, hooks view, toggles and overrides; registration and lazy TUI helper loading. |
| `skills/*/hooks/triggers.json` | Shipped manifests: `pr-strategy` (`pretool` on `gh pr *`/`gh stack *`, `readFirst` on `pr_publish`) and `content-quality` (`readFirst` on `comments_audit`). |

## Registries and scopes

- **Global registry** — `<pi config root>/skills/skills.json`: `~/.pi/skills/skills.json`, or
  `~/.gentle-shell/skills/skills.json` under Gentle Shell's isolated home. `PI_WORKSPACES_SKILLS_FILE`
  overrides the path.
- **Project registry** — `<cwd>/.pi/skills/skills.json`, or `<cwd>/.gentle-shell/skills/skills.json`
  under Gentle Shell; each entry may override `enabled` and `hooks.enabled` for that cwd.
- Every entry is keyed by the resolved `SKILL.md` path. `before_agent_start` refreshes the registry
  from the host skill list: loaded skills are `available: true`, missing ones stay recorded as
  `available: false` (never deleted), and same-name collisions record both with only the loaded
  winner available. The write is additive: user hooks, manual values, unknown keys and disabled flags
  survive; there are no duplicates. A missing global file is seeded read-only from a legacy
  `~/.agents/hooks.json`.
- `enabled: false` removes the skill from the agent context (`systemPromptOptions.skills`) and turns
  its hooks off; `hooks.enabled: false` only turns the hooks off; `available: false` disables hooks
  automatically.

## `/skills` panel

Opens as a bottom section in Pi's input slot (`╭─ Skills … esc ─╮`, the editor is replaced while it is
open). The list shows each available skill with a `global`/`project` scope tag, `disabled`/`hooks off`
markers and a `project` override marker when one applies.

- List: `↑↓ navigate` · `enter open` · `esc close` (also `j`/`k`).
- Detail (`enter`): scope, effective enabled state with both scope values, skill path, and a `hooks`
  subsection with `prompt`/`pretool`/`posttool` totals. `g` toggles the global entry's `enabled`;
  `p` writes or toggles the project override; `h` (or `t`) toggles only the owning entry's hooks;
  `o` writes or toggles the project hooks override (`{ name, path, hooks: { enabled } }` minimal
  form); `enter` opens the read-only hooks view listing configured rules; `esc` returns.
- `available` is automatic and cannot be changed from the panel. Hooks are displayed, never edited.

The panel never mutates hook rules and writes only the minimal registry fields needed for a toggle
(see `tests/pi/skills-command.test.ts`).

## Hook manifests (`hooks/triggers.json`)

A skill may ship `hooks/triggers.json`:

```json
{
  "enabled": true,
  "prompt": [],
  "pretool": { "bash": ["gh pr create"] },
  "posttool": {},
  "readFirst": ["pr_publish"]
}
```

- `pretool` refuses the first matching call with a reminder pointing at the skill, then settles the
  skill so the next matching call passes.
- `posttool` steers a reminder after the tool call; `prompt` matches the user's prompt; `prompt` and
  `posttool` activations show in the TUI as `Skill hook · <trigger> · <skill>`.
- `readFirst` names tools a call may never reach until that skill's `SKILL.md` was read in the
  session — the match is the exact tool name, including tools invoked through codemode
  (`comments_audit`, `pr_publish`). It does not settle: every call is refused again until the read.
- `enabled: false` turns every rule off. Unknown keys or malformed fragments reject the manifest; an
  invalid manifest never breaks the host.

The trigger index is built from the host skill list when present and from the parent's existing
registry documents read-only when the host hides skills (Gentle Shell can empty
`systemPromptOptions.skills`). Child sessions run the non-prompt hooks (`pretool` block-once,
read-settling, `posttool` steering) so delegated workers stay covered; prompt-phase hooks are disabled
in children because child messages come from the parent.

## Skill read guard

Skill `SKILL.md` files are read whole through Pi's `read` tool only: a bash command that tries to read
a skill file is refused (`Blocked: skills are read completely with the read tool, never through bash.
Use read on <path>.`), and `read` calls that target a skill drop `offset`/`limit` so the read settles
the skill completely.

## Compatibility with superseded skills

While this package's `pr-strategy` skill is present (always, with no flip), the superseded
`gentle-ai-chained-pr` and `gentle-ai-branch-pr` skills are hidden from the agent context: their host
entries are marked `disableModelInvocation`, their registry entries are set to `enabled: false`
regardless of path (and restored to `enabled: true` once our skill is gone), and their triggers are
muted — including in child sessions. `/skill:` still works and Gentle Shell is never modified.

## Limits

- The registry schema covers availability, `enabled` and `hooks`; a per-skill tool configuration
  (`tools` allowlist) is not part of `skills.json` yet.
- Hooks are prompts and refusals, not a security sandbox: a determined model can still write code
  after reading the skill; the gate guarantees the skill was read, not that it was obeyed.

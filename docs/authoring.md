---
title: Authoring tools, guards, messages and skills
owner: TBD
sources:
  - extensions/chained-pr.ts
  - extensions/pi-workspaces.ts
  - lib/delegation.ts
  - lib/guard.ts
  - lib/bash-writes.ts
  - lib/skills/skill-triggers.ts
  - lib/skills/skill-registry.ts
  - lib/skills/skill-files.ts
  - skills/pr-strategy/SKILL.md
verified: 4d6b720
status: current
---

# Authoring tools, guards, messages and skills

How this package writes the surfaces an LLM reads and calls: tools, guards, messages, hooks and
skills. Wording rules and evidence live in [llm-messages.md](llm-messages.md); this guide covers
where each piece lives, its required shape before merge and the checks that pin it.

## Tools

### Registration and exposure

- Put each standalone tool in its own `extensions/*.ts` entry and list it under `package.json`
  `pi.extensions` (see `extensions/chained-pr.ts`; `candidate_changes` lives in
  `extensions/pi-workspaces.ts`).
- Export a default `install(host)` that only registers, and a separate exported
  `*ToolDefinition(deps = {})` factory so tests drive the definition without a Pi host.
- Choose exposure deliberately:
  - default (`direct`): declared to the model while active;
  - `exposure: "codemode"`: callable from codemode scripts as `tools.<name>({...})`, listed in the
    codemode section, not a top-level tool (`candidate_changes`, `pr_publish`). This package's
    workflow tools are codemode-exposed. The skill that teaches the tool must say
    `await tools.<name>({...})` and how to find it (`ALL_TOOLS`, `searchTools("<name>")`).

### Schema and descriptions

- Root schema is a plain object with `additionalProperties: false`; no root `oneOf`/`anyOf`/`allOf`
  or other union keywords (providers reject them and the whole request fails).
- Keep only fields the model uses; allowed values and defaults belong in the field's `enum` /
  `description`. Validate again in `execute` and throw `${tool}: ...` messages naming the valid
  values.
- Write the tool `description` as an imperative contract (3–4 sentences): what it does, when to
  use it and when not to, hard boundaries with the allowed alternative, and the caveat that
  changes behaviour (for example: "exit 9 means stacks are disabled for the repository (publish falls back to plain `gh`)").
  Do not put command recipes or the agent's workflow in the description.
- Keep `promptSnippet` to one line naming the tool; at most three `promptGuidelines`, each naming
  the tool. A codemode tool's guideline should still spell out the invocation (`tools.pr_publish`)
  and the decision the model must not skip (e.g. ask the user for strategy).
- Do not repeat the schema's exact fields and values in `SKILL.md`: the schema and tool help are
  the lower level that carries them.

### Results

- Return a compact text summary for the model (bounded lines, no full documents/logs) and put
  structured data in `details` (`ok`, `action`, `strategy`, `mainPr`, `prs`, `backend`,
  `code`, `recommendation`, skipped items).
- Failures the model can act on return an outcome with a concrete next action (for example exit 9
  → plain-`gh` fallback); a refusal or validation throw names the offending field. Never
  return opaque codes alone.
- Pin the user-visible contract with a golden/behavior test: schema properties and enums,
  exposure, description anchors, promptSnippet/guidelines, summary compactness and refusal paths
  (`tests/pi/chained-pr-tool.test.ts`, `tests/pi/tool-reconcile.test.ts`).

## Guards and model-facing messages

### Message anatomy

Every refusal or guard message says, in 2–4 short sentences and ≤ ~60 words:

1. what was refused or blocked, naming the path/branch/id;
2. why, as a fact;
3. the next exact action (command, tool call or path);
4. what stayed unchanged or still works ("Nothing was written; reads stay available.").

Use imperative voice, one rule per line, one meaning in one place, stable prefixes
(`Blocked:`, `pi-workspaces refused this ...:`) and `label: value` lines for compact blocks. Keep
the machine fields (`code`, `id`, `path`, `status`) in `details`; prose carries the decision. Do
not repeat a static rule on every completion when the tool metadata already owns it. Full wording
rules: [llm-messages.md](llm-messages.md).

### Where guards live

| Guard | Where | Behaviour |
| --- | --- | --- |
| Primary-checkout write guard | `lib/guard.ts`, `lib/bash-writes.ts`, wired in `extensions/pi-workspaces.ts` `tool_call` | Blocks write-family tools and detected bash write targets in the protected primary checkout on its principal branch; one live session at a time claims primary-checkout writes and branch switches (`lib/registry/primary-claim.ts`), other sessions get a worktree-only refusal, and the owner's claim is released with automatic normal return to the principal branch on session close or leaving the checkout (`lib/primary-checkout.ts`). Reads, ignored targets, other worktrees and delegated children stay allowed. Bash detection is heuristic: redirections, chains, heredocs, file utilities, mutating git and literal inline Python/Node writes; dynamic targets stay a documented limitation. |
| ODD write route | `lib/odd-route.ts` before the guard | Creating/reusing an ODD workspace, rewriting `event.input.path` into the workspace, registering the target and adding the note; a failed creation blocks the write with the cause. The primary checkout's own delegation-parent record (`primary:<repoId>`) is never an addressed workspace, so a write into the primary checkout stays with the guard. |
| Skill read guard | `lib/skills/skill-files.ts`, wired in `extensions/pi-workspaces.ts` | Blocks bash reads of a skill's markdown documents (`SKILL.md`, the skill's own standalone `.md`, and `.md` references inside its folder) so a skill is loaded completely with the `read` tool, never through bash. Scripts and other assets inside the skill folder are not skill-read files: bash may run them and `read` keeps its `offset`/`limit`. |
| Skill hooks | `lib/skills/skill-triggers.ts` + `lib/skills/skill-registry.ts` | `pretool` refuses a matching tool call once with "Read and follow the skill `<name>`: `<path>`" as the block reason; `readFirst` refuses every call to a named tool until the skill was read, without settling it; `posttool`/`prompt` steer a reminder; a successful `read` of `SKILL.md` or `/skill:<name>` settles the skill. |
| Delegation launch guard | `lib/adapter/intercept.ts`, `lib/adapter/gentle-shell.ts`, `lib/delegation.ts` | In strict mode refuses a write-capable worker that cannot be isolated (or whose launch has no prepared workspace), creates the isolated child worktree, injects `workspace_root` and rewrites prompt mentions of the parent/primary worktree paths to that child. Verify/explore roles stay untouched. |

When adding or changing a guard:

- Put the pure decision/string in the owning module (`lib/**`), not in the extension wiring;
  return structured details separately from the prose reason.
- State the preserved outcome in the text and verify it in a test: the blocked call leaves the
  target file, index, branch and counters unchanged; the allowed parallel case still works.
- Keep refusals near where the condition is known; do not duplicate the same rule in guard,
  completion block and tool description.
- Add/update a golden-string assertion for the stable prefix and anchors (what, next action,
  preserved state) plus a scope test (allowed on the other branch/worktree/role).

## Skills

### Layout and metadata

```text
skills/<kebab-name>/
├── SKILL.md
├── hooks/triggers.json      # optional
├── references/*.md          # optional, read only when needed
└── assets/                  # optional
```

`package.json` declares `"skills": ["./skills"]` under `pi` and publishes `skills` in `files`.
Frontmatter:

```yaml
---
name: <kebab-name>           # matches the directory
description: "Trigger: <trigger phrases first>. <what it does / when to load>."
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "1.0"
---
```

- The description is one physical quoted line, trigger-rich, with essential trigger words first;
  include EN/ES paraphrases when users ask that way. If a codemode tool needs the skill's rules
  before the first call, say the tool name and the invocation in the description.
- Keep the skill contract in `SKILL.md` in this section order: `Activation Contract`, `Hard
  Rules`, `Decision Gates` (table), `Execution Steps`, `Output Contract`, `References`.
- Budget: target 180–450 tokens, recommended max ~700, hard max ~1000 (current `pr-strategy` is
  ~4 KB). When a rule grows, move detail to `references/` behind a link that says when to read it.
  The skill owns decisions and hard rules; the tool schema/help owns exact fields, values and
  usage syntax; do not copy them twice.
- Tool skills keep a compact cheat sheet (one full call per common operation), hard shapes that
  models get wrong, and an index of every other public action by name. Write commands as usage
  lines (`gh stack merge <pr> --yes --merge`), with the required flags inline.
- Rename or move a skill in the same change that updates its name constants, compatibility filter,
  package/docs references and tests. After a rename/move, refresh the skill registry when available
  (`/skill-registry:refresh`); the registry is keyed by resolved `SKILL.md` path and is append-only.

### Skill hooks manifest

A skill's `hooks/triggers.json` is the **complete hooks object**, the same shape the registry
stores in its entry's `hooks`:

```json
{
  "enabled": true,
  "prompt": [],
  "pretool": {
    "bash": ["gh pr create", "gh stack submit"]
  },
  "posttool": {},
  "readFirst": ["comments_audit"]
}
```

- Top-level keys: optional `enabled` (boolean), `prompt` (list of phrases matched against the user
  prompt), `pretool` and `posttool` (objects keyed by `bash`, `read`, `write`, `edit` → match
  strings), and `readFirst` (list of non-empty tool names). Anything else is rejected as a whole
  document; malformed phases contribute nothing.
- `readFirst` names tools a call may not reach until that skill's `SKILL.md` was read in the
  session: the match is the exact tool name (including tools invoked through codemode), every
  matching call is refused with "Read and follow the skill `<name>`: `<path>`", and the refusal
  does not settle the skill (unlike `pretool`, which blocks once); reading `SKILL.md` or
  `/skill:<name>` opens the gate.
- On first registration the registry entry's `hooks` equals this complete object (`enabled`,
  `prompt`, `pretool`, `posttool`, `readFirst`); a file `enabled: false` disables its hooks by default, while a
  manual `hooks.enabled` value in `skills.json` survives later refresh. Updates are additive and
  never delete entries; `available` follows host loading.
- The legacy flat manifest shape (`prompt` plus `bash`/`read`/`write`/`edit` rule arrays with
  `{when, match}`) stays readable for older skills; new skills use the canonical object.
- Compatibility: when this package's `pr-strategy` skill is loaded (always, with no flip;
  `gh stack` is optional extra compatibility, not a requirement),
  `lib/skills/hidden-skills.ts` marks both superseded skills (`gentle-ai-chained-pr` and
  `gentle-ai-branch-pr`) as `disableModelInvocation` in the host skill list (never dropping
  the entries, so Gentle Shell's effective-skills block suppresses its on-disk duplicates
  instead of re-advertising them), persists `enabled: false` on the registry entries that own
  them (matched by name, any path) and restores `enabled: true` when our skill is gone, and
  mutes their triggers in primary and child sessions. Delegated child sessions run the
  non-prompt skill hooks (`pretool` block-once, successful-read settling, `posttool`
  steering) even when Gentle Shell hides Pi's skills catalog in package children
  (`systemPromptOptions.skills` emptied): the child trigger set is built from the host list
  when present and from the parent's existing registry documents read only — global plus the
  parent workspace's project registry (resolved via the child workspace's `parentWorkspaceId`
  record, falling back to the repository primary path, otherwise the cwd; never the child's
  own cwd project registry when a parent cwd is known, even when the child is delegated into
  another worktree) — manifests via `manifestsOfRegistry`, falling back to a skill's on-disk
  `hooks/triggers.json` only when it has no registry entry — respecting `enabled` /
  `available` / `hooks.enabled` and pruning hidden names computed over host + registry
  names combined. Prompt-phase hooks (`prompt` matching and `/skill:` input settling) are
  disabled in children, because child messages come from the parent agent, not the user.
  Registry refresh/writes and workspace routing/guards stay primary-only: children never
  call the registry update or create/rewrite registry files (the superseded `enabled`-flag
  sync over existing entries is the only child registry write — over the global plus the
  parent project registry, never child worktree files — and it never creates a file
  when none exists); piWorkspaces-disabled sessions skip the triggers entirely but still
  sync those flags. When `gh stack` is missing there is no flip: chain strategies publish
  with plain `gh` through the always-registered `pr_publish` tool (its output reports
  `backend: gh`), `pr-strategy` is never hidden for that reason, and the superseded skills
  stay hidden. `/skill:` still works and Gentle Shell is never modified. Do
  not edit the foreign skills or their own files to hide them.

### Skill verification

- Test the frontmatter `name`, description/trigger line and section order
  (`tests/core/skills/pr-strategy-skill.test.ts`).
- Test `hooks/triggers.json` parses canonically and that the registry entry's `hooks` is
  deep-equal to the complete file (`tests/core/skills/hooks-manifest-format.test.ts`).
- Test links resolve to shipped files, the body stays within its byte budget, and the skill tells
  the agent how to reach a codemode tool (`tools.pr_publish`).
- Test behavior with the fake Pi host: context filtering, hidden superseded skill, pretool
  settling (`tests/pi/hidden-skills.test.ts`, `tests/pi/skill-hooks.test.ts`).
- If `skill-diet` is installed, run its check on the skill directory (size + link check) and keep
  the before/after size in the commit message when rewriting a skill.
- Update `README.md`, `docs/design.md` and `docs/testing.md` in the same change when names, hooks
  format or exposure change.

## Before opening the PR

1. New or changed tool: schema/exposure/description/guidelines pinned by a test and compact result
   verified.
2. New or changed guard: refusal anatomy (what, why, next, preserved), golden-string and
   allowed/blocked scope tests.
3. New or changed skill: style-guide order, trigger-rich description, size budget, canonical
   `hooks/triggers.json`, resolved links and updated name/compat references.
4. `npm test`, `npm run typecheck`, `npm run lint` green; package contents include `skills`.

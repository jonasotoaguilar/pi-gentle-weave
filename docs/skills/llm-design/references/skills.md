# Skills: levels, diet, formats, evaluation

Read before writing or changing a skill, its references, or deciding whether a token cut is safe.

## Levels and editing

| Level | Holds | Loaded |
| --- | --- | --- |
| `description` | one trigger per case | every session |
| `SKILL.md` | decisions every task needs | when the skill is used |
| `references/` | depth for one case, behind a link saying when to read it | when that case comes up |
| tool help / replies | exact names, fields, values, usage | when the tool is called |

- Stop at the first edit step that handles the change: fix below the skill (clearer error, check, test); check a fresh session needs the line at all (if it succeeds without it, add nothing); edit the existing line instead of appending; pick its level; write the rule, not the story — the incident goes in the commit.
- A skill documents the tool contract; it never carries a choice the tool can derive from config/state. If the skill would have to say "do not ask X" while the model still picks X, move X into the tool/schema/handler (default, validation, refusal) and let the skill state the omission/default contract. The prohibition line alone is a patch, not a fix.
- Put each meaning once across `description`, `SKILL.md`, `references/` and the tool's docs.
- Never silently delete a skill's intent; mark ambiguity for the human.
- Keep the skill self-contained: reference only files inside its own folder; never cite external docs, URLs, sources or history. Read sources to write it, then leave them out.

## Skill shape

- Frontmatter: `name` matches the directory; `description` is one physical quoted line, trigger-rich, triggers first, with paraphrases in the user's languages; name a callable tool and its invocation when its rules are needed before the first call. Keep `license` and `metadata.author/version`.
- Body section order: `Activation Contract`, `Hard Rules`, `Decision Gates` (table), `Execution Steps`, `Output Contract`, `References`.
- `SKILL.md` budget: target 180–450 tokens, ~700 recommended, ~1000 hard (about 4 KB). Over the cap: move detail to a reference behind a when-to-read link, or cut.
- Diet triggers: the file is >10% larger than its last diet commit, or one idea appears twice -> full diet. Record before/after bytes in the commit message and offset growth with a cut.
- Tool skills: a cheat sheet (one full call per common operation, hard shapes and the working alternative) plus an index of every other public operation by name only, grouped.
- Formats: usage line for shell commands (flags inline), TypeScript signature for code, JSON for native/MCP; defaults inline (`<ms>=20000`). Usage lines beat tables (~1.5x), JSON Schema (~3x) and OpenAPI (~5x) in tokens.
- References: link with the case that needs them; they load only when read, and host read limits can truncate tails (e.g. 50 KB), so scope each reference.
- When the host supports hook manifests (`enabled`, `prompt`, `pretool`, `posttool`, `readFirst`), keep the manifest equal to the registry entry: `pretool` blocks once and settles; `readFirst` blocks every named-tool call until the skill is read; `posttool`/`prompt` steer reminders; delegated children run non-prompt hooks only.

## Evaluation: effectiveness before tokens

- A smaller surface that lowers task success, adds turns or triggers retries is a regression even if it saves tokens. Success first, then turns/cost, then tokens; never trade the first for the last.
- Run the evaluation before cutting: versions none (no skill/message), before, after. A line every no-skill session already satisfies is cuttable; a line whose removal breaks success stays.
- 10–15 one-line tasks from real logs, each with a fixture and an expected end-state checked by a script, covering every "never" rule and the risky areas. Rules that cannot fail on the host get no task.
- Each task 3 runs per version, same model, fresh session. Score every call, not just the last; assert the end-state. Read failures first — the scorer is usually wrong first. Loosen a rule only when a fresh no-skill session already judges it sufficient.
- Adoption is not efficiency: a strict rule can raise desired-tool calls and still raise turns and cost (105 calls/8 cells but 65 in one cell). Accept only when success holds and turns/cost do not regress.
- Move a MISS up a level (to the tool help, error or check) before adding more prose. A deterministic choice (from config/state) moves all the way into the tool/schema/handler; skill wording then documents it and never re-decides it.
- Pin text changes with tests: frontmatter and description, section order, byte budget, links resolve, hook manifest equals the registry, every rule covered. Record tested-with/tested-on and pass rates in the commit, not in the prompt.

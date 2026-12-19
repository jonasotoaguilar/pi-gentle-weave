# Visible skill hook activations in the TUI

Feature: `skill-hook-visibility`. Branch `fix/skill-hook-visibility`, base `main` (`57239c6`).

## Specs

- **S1** — `prompt` and `posttool` skill hook activations show apart in the TUI as a custom message block whose first line names the hook kind and skill(s): `Skill hook · <prompt|posttool> · <skill names>`, followed by the reminder text. `pretool` stays what it already is: a blocking tool error (`{ block: true, reason }`) with no separate custom message. User: "el hook de skill no he visto qeu salte, nose si porque no se ha activado o porqeu le falta tipo [Image#22]. Que se vea en la tui aparte cuando se activo el hook. Aunque ese seria mas bien para el tipo prompt y para el tipo postool, porque el pretool es bloqueante o sea no sale aparte, sale como error de la misma tool."
- **S2** — Hook activation itself is unchanged (registry manifests, trigger session, settlement on read/`/skill:` and reset on `session_compact`). Note: the current user registry has skills with `pretool` rules only (no `prompt`/`posttool` rules), so no prompt/posttool block appears until such a rule is configured.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Prefix prompt/posttool skill-hook blocks with `Skill hook · <trigger> · <skill>` in `extensions/pi-workspaces.ts`; tests and docs | S1, S2 | inline | this branch |

## Log

- **L1** (user): "otra duda, el hook de skill no he visto qeu salte, nose si porque no se ha activado o porqeu le falta tipo [Image#22]. Que se vea en la tui aparte cuando se activo el hook. Aunque ese seria mas bien para el tipo prompt y para el tipo postool, porque el pretool es bloqueante o sea no sale aparte, sale como error de la misma tool."
- **L2** (evidence): registry inspection shows every configured skill hooks entry has only `pretool` rules (`prompt: []`, `posttool: {}`); `pretool` fires as the tool's block reason, which is why no separate hook block had been seen.

---
name: llm-design
description: "Trigger: write or change anything an LLM reads or a tool surface it calls — tool description, schema, output, guideline, skill, guard, reminder, agent docs."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.0"
---

# LLM Design

## Activation Contract

Applies to every LLM surface (skills, tools, schema, prompts, guards, reminders, output, agent docs), not only skills. Load before editing any; project docs win where stricter.

## Hard Rules

- Every token enters context: keep what changes a decision, cut the rest. Optimize after behaviour holds: success, then turns/cost, then tokens.
- Write imperatively; drop politeness, hedges, metaphors, ALL-CAPS, history. One rule per line, once, in its surface, with scope.
- Prefer positive form; prohibit only for a real bypass, paired with the allowed action. Strict "NEVER X; use Y" plus bridge beats soft "prefer"; "MUST" drops when the task can finish without it.
- Place constraints at the decision point (description, schema, end of instruction), never only mid-context or far in the prompt.
- Learned habits (shell, grep) dominate new tools; results do not transfer across models.
- Narrowest layer reaching the decision: schema > description > result > error > system prompt.
- Deterministic choices from config/state belong in the tool/schema/handler (default, validation, refusal), not model wording. A "do not ask"/"never X" line that leaves the decision to the model is a patch, not a fix: move the decision into the tool/schema/handler.
- Schema: plain-object root (no `oneOf`/`anyOf`/`allOf`); enums/defaults in field description; validate in handler.
- Output: compact summary, exact ids/paths/totals, next action last, stop signal, structured `details`, handle not truncation.
- Refusal: what, why as fact, next action last, what stayed unchanged; 2–4 sentences, ~60 words.
- Reminders are weak: non-blocking, once, one fact. A bypassable guard is bypassed; enforce only where no alternative exists.
- Skills: `description` = triggers; `SKILL.md` = decisions every task needs (180–450 tokens target, ~700 recommended, ~1000 hard); `references/` = one case behind a when-to-read link.
- A skill is self-contained: only its own files; never copy schema fields or help text into it.
- Measure before cutting (before/after/none eval or golden test): no-skill-pass lines are cuttable; removal-breaking lines stay.

## Decision Gates

| Surface | Owns |
| --- | --- |
| Description, snippet, guideline | contract, selection, params, when/not; one line names the tool |
| Schema / input | names, types, enums, defaults incl. omitted-value resolution from config/state, what it is NOT |
| Output / result | next facts, totals, stop signal, `details`, handle |
| Skill, references | decisions, gates, cheatsheet call; one-case depth |
| Guard / refusal | invariant, next action, preserved state |
| Reminder / steering | one non-blocking nudge, once |
| Agent docs | rationale, evidence; never model-loaded |

## Execution Steps

1. Name the owning surface; first check whether the decision can leave the model (tool/schema/handler), then write the smallest text that changes the decision.
2. Put it at the decision point, imperatively, once; cut what the model cannot act on.
3. Budget: description 3–4 sentences (~100–150 tokens); snippet/guideline one line.
4. Pin with a golden test or before/after/none eval; numbers go in the commit, not the prompt.

## Output Contract

Surface text plus one line on the changed behaviour and the check; report budget or scope conflicts.

## References

- [references/llm-behavior.md](references/llm-behavior.md) — behavior, evidence, diagnosis.
- [references/tools.md](references/tools.md) — description, schema, output, refusal.
- [references/skills.md](references/skills.md) — levels, diet, formats, hooks, eval.
- [references/guards-reminders.md](references/guards-reminders.md) — guards, steering, adoption.
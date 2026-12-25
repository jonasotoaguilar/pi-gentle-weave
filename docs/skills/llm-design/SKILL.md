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

Load before editing every LLM surface, not only skills; project docs win if stricter.

## Hard Rules

- Tokens: keep what changes a decision; cut what the model knows or cannot act on. Optimize after behaviour holds: success, then turns/cost, then tokens; lowering success or adding retries is a regression.
- Write imperatively; drop politeness, hedges, metaphors, ALL-CAPS, history. One rule per line, once, in its surface; state scope (where, when, when not).
- Prefer positive form; prohibit only for a real bypass, paired with the allowed action. Strict "NEVER X; use Y" plus bridge call beats soft "prefer" when it closes a real bypass; "MUST" drops when the task can finish without it.
- Place constraints at the decision point (description, schema, end), never only mid-context or far in the prompt.
- Learned habits (shell, grep) dominate new tools; design for selection first across models.
- Use the narrowest layer reaching the decision: schema > description > result > error > system prompt; schema outranks description, description outranks name.
- Deterministic choices from config/state belong in tool/schema/handler (default, validation, refusal), not wording; a "do not ask"/"never X" line leaving the choice to the model is a patch: move it into the handler.
- Schema: plain-object root (no `oneOf`/`anyOf`/`allOf`), enum/default in field description, validate in handler.
- Output: compact summary, next facts (exact ids, paths, totals, next action last), stop signal, structured `details`, handle not silent truncation.
- Refusal: what was refused (object/path/id), why as fact, next action last, what stayed unchanged or works; 2–4 sentences, ~60 words max.
- Reminders are weak: non-blocking, once, one actionable fact. A bypassable guard is bypassed; enforce invariants only where no alternative exists.
- Skills: `description` = triggers; `SKILL.md` = decisions every task needs (180–450 tokens target, ~700 recommended, ~1000 hard); `references/` = one case per when-to-read link.
- Self-contained skill: only own files; no external docs/URLs/sources/history; never copy schema/help text.
- Measure before cutting: before/after/none eval (success, turns/cost, tokens) or golden test. No-skill-pass lines are cuttable; removal-breaking lines stay.

## Decision Gates

| Surface | Owns |
| --- | --- |
| Description, snippet, guideline | contract, selection, params, when/not; names the tool |
| Schema / input | names, types, enums, defaults (incl. omitted resolution), what it is NOT |
| Output / result | next facts, totals, stop signal, `details`, handle |
| Skill, references | decisions, gates, cheatsheet call; one-case depth |
| Guard / refusal | invariant, next action, preserved state |
| Reminder / steering | one non-blocking nudge, once |
| Agent docs | rationale, evidence; never model-loaded |

## Execution Steps

1. Name the owning surface (handler before text); write the smallest text changing the decision.
2. Put it at the decision point, imperatively, once; cut what the model cannot act on.
3. Budget: description 3–4 sentences (~100–150 tokens); snippet/guideline one line.
4. Pin with a golden test or before/after/none eval; numbers go in the commit.

## Output Contract

Surface text plus one line on changed behaviour and check; report budget/scope conflicts.

## References

- [references/llm-behavior.md](references/llm-behavior.md) — behavior, diagnosis.
- [references/tools.md](references/tools.md) — description, schema, output, refusal.
- [references/skills.md](references/skills.md) — levels, formats, hooks, eval.
- [references/guards-reminders.md](references/guards-reminders.md) — guards, steering, adoption.

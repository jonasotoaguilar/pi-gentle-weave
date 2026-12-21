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

Load before editing text an LLM reads or a tool surface it calls; project docs win where stricter.

## Hard Rules

- Every token enters context: keep what changes a decision; cut what the model knows or cannot act on. Optimize after behaviour holds: success, then turns/cost, then tokens; lowering success or adding retries is a regression.
- Write imperatively; drop politeness, hedges, metaphors, ALL-CAPS, history. One rule per line, once, in its surface; state scope (where, when, when not).
- Prefer positive form; prohibit only for a real bypass, paired with the allowed action. Strict "NEVER X; use Y" plus bridge call beats soft "prefer" when it closes a real bypass; "MUST" drops when the task can finish without it.
- Place constraints at the decision point (description, schema, end of instruction), never only mid-context or far in the prompt.
- Learned habits (shell, grep) dominate new tools; results do not transfer across models. Design for selection first.
- Use the narrowest layer reaching the decision: schema > description > result > error > system prompt; schema outranks description, description outranks name.
- Schema: plain-object root (no `oneOf`/`anyOf`/`allOf`), enum/default in the field description, validate in the handler.
- Output: compact summary with next facts (exact ids, paths, totals, next action last), stop signal, structured `details`, handle instead of silent truncation.
- Refusal: what was refused (object/path/id), why as fact, next action last, what stayed unchanged or works; 2–4 sentences, ~60 words max.
- Reminders are weak: non-blocking, once, one actionable fact. A bypassable guard is bypassed; enforce invariants only where no alternative exists.
- Skills: `description` = triggers; `SKILL.md` = decisions every task needs (180–450 tokens target, ~700 recommended, ~1000 hard); `references/` = one case behind a when-to-read link.
- A skill is self-contained: only its own files, no external docs, URLs, sources or history. Never copy schema fields or help text into it.
- Measure before cutting: before/after/none eval (success, turns/cost, tokens) or golden test. No-skill-pass lines are cuttable; removal-breaking lines stay.

## Decision Gates

| Surface | Owns |
| --- | --- |
| Description, snippet, guideline | contract, selection, params, when/not; one line names the tool |
| Schema / input | names, types, enums, defaults, what it is NOT |
| Output / result | next facts, totals, stop signal, `details`, handle |
| Skill, references | decisions, gates, cheatsheet call; one-case depth |
| Guard / refusal | invariant, next action, preserved state |
| Reminder / steering | one non-blocking nudge, once |
| Agent docs | rationale, evidence; never model-loaded |

## Execution Steps

1. Name the owning surface; write the smallest text that changes the decision.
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
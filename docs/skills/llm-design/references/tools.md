# Tools: description, schema, output, refusal

Read before writing or editing a tool's description, input schema, result, guideline, or refusal.

## Description

- Contract re-sent every request: purpose first, then when to use, when not, parameters (including what each is NOT), side effects, hard boundaries with the allowed alternative.
- Put the precondition here, never the workflow: no command recipes, no how-to-verify steps.
- Budget 3–4 sentences (~100–150 tokens). Snippet one line naming the tool; at most 3 guidelines, each naming the tool. Measured shipped budgets: description <= ~1600 B, snippet <= 160 B, guidelines <= 512 B.
- Disambiguate against sibling tools by name; never advertise an action the runtime cannot perform.
- Tool-local redirect beats a global prompt section: put the "use this instead of bash grep" line in the tool's own description, snippet or guideline.

## Strict rule (selection lever)

Use only when a real bypass exists (the model currently reaches for another tool):

```text
Strict rule: NEVER use bash cat, grep, rg, sed, find, ls, awk to read source; bash only for builds, tests, git, running programs.
grep -> search({ query: "X" }); find -> search({ query: "src/**/*.ts" }); read a big file -> read({ path: "big.ts", outline: true })
```

- Measured: strict NEVER + bridge raised adoption 27/2 cells -> 105/8 cells, negligible prompt overhead, but not fewer/cheaper calls until outputs stop re-verify loops.
- A rule the task can finish without is dropped; "MUST use X" needs X to be necessary and complete-in-scope.
- Keep 0–3 concise examples in the stable prefix; more or per-mode examples cost turns.
- Never grow the global system prompt to fix one tool's selection when the tool's own surface can say it.

## Schema / input

- Plain object at the root, `additionalProperties: false`. Root `oneOf`/`anyOf`/`allOf` is rejected by providers and fails every request.
- Only fields the model uses; field names and descriptions carry the choice (schema > description > name: renaming `to` -> `recipient_id` cut selection to 1–10%; identical descriptions removed most of the penalty).
- Enums and defaults in the field description; validate again in the handler and fail with `tool: ...valid values` (never trust the schema alone).
- Say what a parameter is NOT when a plausible wrong value exists.
- Deterministic choices derived from config/state belong in the tool/schema/handler, not in model wording: give the field omission/default semantics in the schema, resolve it in the handler when omitted, validate and refuse there; an explicit value the caller passes still overrides the default when valid. The model passes what it knows (user intent, content, explicit overrides); derivable defaults stay in the handler.
- Adding a prohibition or reminder ("do not ask", "never X") while the model must still make that choice is a patch, not a fix — it competes with every other instruction and decays. Remove the decision from the model first; description and skill text then only document the resulting contract.
- When the facts a resolution depends on are unknown, the handler fails closed: refuse before mutation, naming the missing fact, and name a safe explicit value only when one exists. Never guess a default on unproven state.

## Output / result

- Compact bounded summary with the facts needed next: exact ids, paths, totals, next action last, and a decisive stop signal ("complete within scope — stop") so the model does not re-enumerate to verify.
- Structured facts in `details` (`ok, code, id, path, status, action`); prose carries only the decision.
- Keep identifiers, paths and values verbatim; abbreviate only headers and boilerplate. Smaller output that triggers a re-read or a wrong answer is a regression, not a saving.
- Stage long results behind a recoverable handle plus the exact way to fetch more; never truncate silently (36.8% never fetch a remainder, 85.8% of those still answer).
- Distinct empty, partial and unavailable states, each with its next action. An error names the cause and the next call, never an opaque code alone.

## Refusal / guard message

2–4 short sentences, at most ~60 words, stable prefix (`Blocked:`):

1. What was refused, naming the concrete object, path or id.
2. Why, as a fact.
3. The exact next action last (command, tool, path).
4. What stayed unchanged or still works.

```text
Blocked: src/config.ts is read-only; nothing was written. Copy it to src/config.local.ts, or get write access and retry.
```

- State the preserved state and test it (unchanged file, index, branch; the allowed parallel case still works).
- Review every message: each sentence changes behaviour; the meaning appears once; the next action is concrete; terms come from the glossary; no prohibition without the allowed alternative; machine fields in `details`.

## Never

- Politeness filler, hedging, metaphors, ALL-CAPS body, feature narrative.
- Repeating the description in a guideline, the schema in a skill, or a delivered fact in a completion block.
- A prohibition without the allowed action; doubled negatives; workflow recipes in a description.
- Marking a tool unavailable in prose while the runtime still exposes it; hiding an error behind a code.

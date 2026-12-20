# Agent tool text

The reader is an agent deciding whether and how to call you. A description is a contract,
not a label (Anthropic guidance on writing tools for agents; OpenAI function-calling
guidance): purpose, boundary, side effects, and what each input means. Match the naming and
voice of sibling tools in the same codebase before any generic default.

## Descriptions and parameters

- Every tool and parameter needs a non-empty description (CQ-TOOL-001).
- A description that only restates the identifier ("the branch parameter") carries no
  decision value (CQ-TOOL-002). Add at least one of: purpose, boundary (when not to use
  it), side effect, or input meaning (units, range, format, default).
- Keep tools non-overlapping: if two tools could both answer a request, the boundary —
  which one, when — belongs in both descriptions. One tool, one job.

| Bad | Good |
| --- | --- |
| `branch`: "The branch." | `branch`: "Source branch to build from. Must be checked out locally; use `base` for the target, not this field." |
| `count`: "Number of items." | `count`: "Max items to return, 1–100. 0 is refused; omit for the default page." |
| Tool: "Fetches data." | Tool: "Reads the stored profile for active users only. Writes nothing; returns an empty list when none are active." |

## Results

Return semantic names a reader can act on, not raw internal values (CQ-TOOL-003): prefer
`status: "merged"` with a plain `recommendation` over a bare enum or internal id alone, and
name the next action when one exists. A failure the caller can fix returns that outcome
plainly ("exit 9: stacks are disabled — use a single PR"), never an opaque code or a raw
exception. Keep identifiers that are genuinely needed (a PR number, a path) — the rule is
raw-only values where a readable name exists, not the removal of useful ids.

## Surface checklist

- CQ-TOOL-001 — Every tool/parameter schema entry has a non-empty description.
- CQ-TOOL-002 — A description adds purpose, boundary, side effect or input meaning beyond the identifier.
- CQ-TOOL-003 — Results use semantic names where they exist, not raw ids or status enums.

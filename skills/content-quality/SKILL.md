---
name: content-quality
description: "Trigger: write or edit a comment, docstring, UI/TUI copy, CLI help/error/status text, agent tool description/result, README, docs or ADR; also paraphrases about redacting a comment, writing help text or reviewing an error message. Load before writing prose a reader meets."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.0"
---

# Content Quality

## Activation Contract

Load before writing or editing comments, docstrings, UI/TUI copy, CLI text, agent tool descriptions/results, README/docs/ADRs. Read only the reference for the surface in hand.

## Hard Rules

- Added-fact test: only what the reader cannot recover from the artifact — why, constraint, unit, edge case, consequence.
- Correct beats present: never guess; absent beats invented.
- One home per fact: contract at the declaration, rationale at the local operation, user behavior in user docs.
- Audience language: user surfaces name things users recognize; never session vocabulary.
- Project convention beats house style: match the repository's existing conventions and nearby text before applying any generic default; project files win.
- Timeless artifact: describe the artifact as it is, not the change.
- Never narrate the session: no "now that", "as requested", step/phase/ticket talk.
- Feedback is a finding, not an order: the keep decision belongs to the writer.
- Abstain by default: no comment or paragraph is fine when the artifact already says it.

## Decision Gates

| What am I about to write? | Read first |
| --- | --- |
| Comment or docstring | [comments-and-docstrings.md](references/comments-and-docstrings.md) |
| UI/TUI label, button, error, empty state | [ui-copy.md](references/ui-copy.md) |
| CLI help, error or status text | [cli-text.md](references/cli-text.md) |
| Agent tool description, parameter or result | [agent-tools.md](references/agent-tools.md) |
| README, doc or ADR | [docs.md](references/docs.md) |

## Execution Steps

1. Name the surface and reader; open only that reference.
2. Draft against the added-fact test; delete restatements.
3. Place each fact in its one home; link, don't copy.
4. Re-read for internal leaks, session narration, placeholders.

## Output Contract

The artifact is the output. Report only a judgement the artifact and project conventions cannot settle; silence when clean.

## References

- [comments-and-docstrings.md](references/comments-and-docstrings.md) — when writing any comment or docstring.
- [ui-copy.md](references/ui-copy.md) — when writing GUI/TUI text a user reads.
- [cli-text.md](references/cli-text.md) — when writing `--help`, error or status text.
- [agent-tools.md](references/agent-tools.md) — when describing a tool, parameter or result.
- [docs.md](references/docs.md) — when writing or editing a README, doc or ADR.

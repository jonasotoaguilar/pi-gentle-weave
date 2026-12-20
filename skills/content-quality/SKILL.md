---
name: content-quality
description: "Trigger: write or edit a code comment, inline or block comment, docstring or doc comment in any language; also paraphrases about adding, fixing or removing a comment. Load before writing a comment a reader meets in code."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.0"
---

# Content Quality

## Activation Contract

Load before writing or editing a code comment or docstring. Out of scope: documentation
(README, ADR, guides — owned by the repository's `architecture-docs` skill), user-facing
copy and error text, CLI conventions, and agent-facing text; those are project-specific or
owned elsewhere and this skill does not cover them. Automatic edit feedback is opt-in
(`/content-quality on` per repo or config `contentQuality.enabled`); this skill and
`comments_audit` always work.

## Hard Rules

- Added-fact test (editorial synthesis): keep only what the reader cannot recover from the
  adjacent code — why, constraint, unit, invariant, ordering, edge case, consequence.
- Correct beats present: never guess; absent beats invented.
- Both readers, default none (vendor): comments serve human and agent readers; write only
  a non-self-explanatory fact — why, constraint, or invariant, not what.
- Code and tests outrank comments: never fix code to match a comment; a stale or
  unverifiable comment is a defect — update or delete it in the same change (vendor).
- No rot in prose: no TODO/FIXME/XXX/HACK markers (tracked issue instead) and no fragile
  path or symbol references.
- One home per fact (editorial): contract at the declaration, rationale at the local operation.
- Public-API exception (narrow): a one-line purpose doc is welcome; no `@param` repeating types.
- Project convention beats house style: match the repository's existing conventions and
  nearby text before applying any generic default; project files win.
- Timeless artifact: describe the code as it is, not the change or the session.
- Abstain, unless the code is non-obvious: no comment is fine when the code already says it,
  but a non-obvious fact still deserves one.
- Feedback is a finding, not an order (editorial policy): the keep decision belongs to the writer.

## Decision Gates

| What am I about to write? | Read first |
| --- | --- |
| Code comment or docstring (any language) | [comments-and-docstrings.md](references/comments-and-docstrings.md) |

## Execution Steps

1. Name the reader; open the one reference.
2. Draft against the added-fact test; delete restatements; keep a comment where the fact is non-obvious.
3. Place each fact in its one home; state the contract in the docstring, the local why beside the code.
4. Re-read for commented-out code, session narration, stale names beside changed code, and
   comments left unchanged beside code you just changed.

## Repo audit

- Run `tools.comments_audit` (optional `path`/`out`) for a repo-wide sweep of code
  comments when asked for an audit or a whole-repo view; it returns a short summary and
  writes `.pi/comments/audit.md` stamped with the date and git commit.
- Read that report selectively (search or ranges); it is long by design. Per-file
  comment-density rows are convention-calibrated advisory evidence, never a defect claim.
- The audit never replaces per-edit feedback, and hunk-only stale-comment checks stay
  edit-time only.

## Output Contract

The artifact is the output. Report only a judgement the code and project conventions cannot settle; silence when clean.

## References

- [comments-and-docstrings.md](references/comments-and-docstrings.md) — when writing any code comment or docstring.

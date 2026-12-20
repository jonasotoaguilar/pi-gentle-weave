# Comments and docstrings

Apply the added-fact test first: a comment exists only for a fact the reader cannot recover
from the adjacent code — why, constraint, invariant, unit/format, ordering, edge case,
consequence. No added fact, no comment: abstaining is a pass, and a correct text beats a
present one. Match the doc convention of the file and language (siblings first) before any
generic default.

## Placement

| Kind | Home for | Test |
| --- | --- | --- |
| Declaration doc (docstring) | Contract: meaning, parameters, returns, errors, units, side effects | Would a caller need this without reading the body? |
| Local comment | A fact about this code path only: race, timeout, fallback, caveat | Is it true only here, only now? |
| Block comment | A multi-line rationale spanning a region | Does the region read wrong without it? |

One home per fact: a fact in the docstring does not repeat in the attached inline comment.

## Bad → good

| Bad | Why | Good |
| --- | --- | --- |
| `// increment i` above `i++` | Restates the code (CQ-COM-004) | `// i wraps at 2^31; callers must not persist it across sessions` |
| `// const x = compute(y);` left in place | Commented-out code; history keeps it (CQ-COM-001) | Delete it |
| `/* ===== UTILS ===== */`, `// @author jdoe` | Decorative banner / attribution (CQ-COM-002) | A plain heading the language uses, or nothing |
| `// TODO fix this later` | Marker with no owner or issue (CQ-COM-003) | `// TODO(#123, owner): handle the empty-store case` — or do the work |
| `// Fixed the crash reported yesterday; as requested, now we retry` | Change/session narration (CQ-COM-005) | `// Retry once: the first attempt can race store creation` |
| `// See handleLegacyImport in the old parser module` | Names a symbol outside this scope (CQ-COM-006) | Name a symbol in scope, or state the fact without the distant name |
| Docstring and inline comment both say "timeout is 30 s" | Same fact, two homes (CQ-COM-007) | Keep it in one place; the other omits it |

## Docstring contracts

A docstring earns its place with contract information the signature cannot carry:

- parameters: meaning, range, unit, format, default behaviour;
- returns: meaning, and what empty/null/none cases mean;
- errors: which failures are thrown/raised and when;
- side effects, ordering and preconditions a caller must respect.

Stay in step with the code beside it: when identifiers change, update the doc or remove the
stale part (CQ-DST-001). Keep the sections sibling declarations use — params, returns, errors
— when the file's convention has them (CQ-DST-002). A one-line-per-parameter restatement of
the signature with no contract information is noise (CQ-DST-003):

```text
Bad:  "fetchUser(id): id - the user id. returns - the user."
Good: "fetchUser(id): user by id, or null when no such user exists.
       Throws on a malformed id; does not create one."
```

Language conventions differ (JSDoc, Python docstrings, Go doc comments, Rustdoc): follow the
convention already in the file; never translate one language's doc style into another file.

## Surface checklist

- CQ-COM-001 — No commented-out code in comments.
- CQ-COM-002 — No decorative banners or author attributions.
- CQ-COM-003 — TODO/FIXME/XXX markers carry an owner or issue reference.
- CQ-COM-004 — The comment adds a fact beyond restating adjacent code.
- CQ-COM-005 — The comment describes the artifact, not the change or session.
- CQ-COM-006 — Symbols named are in the enclosing scope.
- CQ-COM-007 — One fact lives in one place, not docstring and comment both.
- CQ-DST-001 — Docstring updated when identifiers beside it change.
- CQ-DST-002 — Docstring keeps the sections sibling declarations use.
- CQ-DST-003 — Docstring adds contract beyond the signature.

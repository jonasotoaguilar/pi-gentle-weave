# UI copy

Write for the person facing the screen, in names they recognize. Error anatomy (NN/g error
guidelines, GOV.UK writing for user interfaces, WCAG 2.2 SC 3.3.1 / 3.3.3): what happened,
why it matters, what is unaffected, the fix, the way out. Match the project's existing copy
voice and term choices before any generic default.

## Rules in action

| Surface | Bad | Good |
| --- | --- | --- |
| Error (CQ-UI-004) | "Something went wrong." | "Could not save the project — the disk is full. Your edits are still in the editor; free space, then try again." |
| Empty state | "No data." | "No projects yet. Create your first project to see it here." |
| Button/label | "Deletion" / "OK" | Verb-first: "Delete project", "Save changes" |
| Internal leak (CQ-UI-001) | "user_id is null (HTTP 500)" | "We couldn't find your account. Try signing in again." |
| Raw error (CQ-UI-002) | `"Failed: ${err.message} ${err.stack}"` shown to the user | Map the error to a plain cause and next step; log the detail |
| Placeholder (CQ-UI-003) | Shipped string still holding `{0}`, `%s` or `TODO` | Fill it, or remove the literal |

## Audience test and internal leaks

Every noun in user copy must be one the reader already knows. Internal leaks to rewrite in
plain names: identifier-cased names (`user_id`, `fetchUser`), `null`/`undefined`, exception
class names, file paths, HTTP status codes, stack tokens, and raw error objects interpolated
into strings (CQ-UI-001, CQ-UI-002). Developer surfaces may use developer vocabulary; user
surfaces never do.

## Localization readiness

Write complete sentences with placeholders inside them ("Saved for {name}"), never
concatenated fragments that break word order in other languages. Keep strings free of idioms
and wordplay, and leave room for expansion — translated text is usually longer.

## Project preferences

Two consistency rules are project preferences, not absolute style: terminology
(CQ-UI-005 — labels for one action share the project's declared term, e.g. always "Delete")
and sibling-label casing (CQ-UI-006 — share the project's declared casing). Both are
preference rules that stay off unless the project enables them; when the project declares
terms or casing, follow the declaration, not a generic default.

## Surface checklist

- CQ-UI-001 — No internal identifiers, states or codes in user-facing copy.
- CQ-UI-002 — No raw error or stack interpolated into a user-visible string.
- CQ-UI-003 — No unfilled placeholder in a shipped literal.
- CQ-UI-004 — A failure message states a cause or a next step.
- CQ-UI-005 — Labels share the project's declared term (preference — off unless the project enables it).
- CQ-UI-006 — Sibling labels share the project's declared casing (preference — off unless the project enables it).

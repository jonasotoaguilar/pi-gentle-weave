---
name: content-quality
description: "Trigger: write or edit a code comment, inline or block comment, docstring or doc comment in any language; also paraphrases about adding, fixing or removing a comment, or a repo-wide comment audit (`comments_audit`, auditing the project's comments). Load before writing a comment a reader meets in code or running a comment audit."
license: Apache-2.0
metadata:
  author: jonasotoaguilar
  version: "1.0"
---

# Content Quality

## Activation Contract

Load before writing or editing a code comment or docstring in any language, and before a repo-wide
comment audit. Edit feedback is advisory and opt-in (`/content-quality on`); this skill always
applies.

## Hard Rules

- Add a fact the reader cannot recover from the adjacent code: why, constraint, invariant, unit,
  ordering, edge case, consequence. No added fact, no comment — abstaining passes.
- Prefer correct over present: never guess. A stale or unverifiable comment is a defect — update
  or delete it in the same change.
- Describe the code as it is, never the change or the session.
- Match the repository's existing conventions and nearby text before applying any generic default;
  project files win.
- Code and tests outrank comments: never edit code to match a comment.
- One fact, one home: the contract at the declaration, the local why beside the operation. Never
  repeat a fact in both a docstring and an inline comment.
- Keep prose durable: no TODO/FIXME/XXX/HACK markers (do the work or track an issue and remove the
  marker), no planning ids or PRD section references, no out-of-scope symbol or missing path, no
  future-intent placeholder ("will be added later"), no check suppression without a stated reason.
  Change narration includes identifier arrows (`old -> new`) after a change verb.
- Remove commented-out code, decorative banners, separators and author attributions.
- Update a docstring when an identifier beside it changes. A docstring adds contract the signature
  cannot carry: parameter meaning, range, unit, format; returns and empty/null cases; thrown
  errors; side effects, ordering, preconditions. A one-line purpose doc is welcome; never restate
  declared types with `@param`/`@return`.
- Treat feedback as a finding, not an order: the keep decision is the writer's.

## Decision Gates

| What am I about to write? | Do |
| --- | --- |
| Inline or block comment | State the local fact only, attached to the line or block below |
| Docstring or doc comment | State the contract; follow the file's language convention |
| Edit beside an existing comment | Verify it still matches; update or remove it |
| Repo-wide audit | Run `tools.comments_audit` (optional `path`/`out`/`base`); read `.pi/comments/audit.md` selectively |

Language doc conventions: TS/JS JSDoc `/** */`; Python PEP 257 docstrings; Go `//`; Rust `///`
outer and `//!` inner; Java/Kotlin/Scala Javadoc/KDoc/Scaladoc `/** */` with tags; C# XML `///`;
Swift and Dart `///`; C/C++/Objective-C Doxygen `/** */` or `///`; PHP DocBlock; Ruby RDoc; Lua
`---`; Haskell Haddock; Elixir `@doc`/`@moduledoc`; Perl POD; R Roxygen `#'`; OCaml `(** *)`;
PowerShell `<# #>`; Julia docstrings; Zig `///` and `//!`; Clojure `;;` or docstring. Shell, SQL,
YAML, TOML, INI, HCL, Nix, CSS/SCSS, HTML/XML, Dockerfile and Makefile use plain comments only.
PHP comments live only inside `<?php … ?>`; Lua long brackets `--[[ … ]]` and Ruby `=begin`/`=end`
close their regions with their own delimiter.

## Execution Steps

1. Name the reader, run the added-fact test, delete restatements.
2. Place each fact in its one home, in the file's existing style.
3. Re-read for commented-out code, session narration, stale names, and comments left unchanged
   beside code you just changed.

## Output Contract

The artifact is the output. Report only a judgement the code and project conventions cannot settle;
stay silent when clean.

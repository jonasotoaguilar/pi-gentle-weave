# Comments and docstrings

Code comments are the whole scope of this skill: inline, block and doc comments in any
language. Documentation (README, ADR, guides) is owned by the repository's
`architecture-docs` skill; user-facing copy, CLI conventions and agent-facing text are out
of scope here.

Apply the added-fact test first: a comment exists only for a fact the reader cannot recover
from the adjacent code — why, constraint, invariant, unit/format, ordering, edge case,
consequence. That list is an editorial synthesis of the docguide API-contract-vs-why split
and the CRAIC comment corpus. No added fact, no comment: abstaining is a pass, and a correct
text beats a present one. Abstention is not unconditional: a "No Comment on Non-Obvious
Code" smell means a non-obvious fact still deserves a comment (EMSE 2023 taxonomy above).
Match the doc convention of the file and language (siblings first) before any generic default.
Feedback labels each finding by severity — `error` (a concrete defect to fix), `warning` (a
probable issue to check), or `info` (a heads-up or reminder) — orthogonal to the rule's
objective/suspect/preference kind.

## Placement

| Kind | Home for | Test |
| --- | --- | --- |
| Declaration doc (docstring) | Contract: meaning, parameters, returns, errors, units, side effects | Would a caller need this without reading the body? |
| Local comment | A fact about this code path only: race, timeout, fallback, caveat | Is it true only here, only now? |
| Block comment | A multi-line rationale spanning a region | Does the region read wrong without it? |

One home per fact (editorial): a fact in the docstring does not repeat in the attached inline
comment (CQ-COM-007).

## Bad → good

| Bad | Why | Good |
| --- | --- | --- |
| `// increment i` above `i++` | Restates the code (CQ-COM-004) | `// i wraps at 2^31; callers must not persist it across sessions` |
| `// const x = compute(y);` left in place | Commented-out code; version history keeps it (CQ-COM-001) | Delete it |
| `/* ===== UTILS ===== */`, `// @author jdoe` | Decorative banner / attribution (CQ-COM-002) | A plain heading the language uses, or nothing — banners and attribution are usually removable, history keeps attribution where it matters, and separators can ease reading |
| `// TODO fix this later` | Marker with no issue/bug reference (CQ-COM-003) | `// TODO(#123): handle the empty-store case` — or do the work |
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
stale part (CQ-DST-001). Document parameters, return value and errors where the convention
of the language or file calls for sections; inferring a missing section from siblings
(at least two siblings exhibiting it) is our editorial operationalization (CQ-DST-002). A
one-line-per-parameter restatement of the signature with no contract information is noise
(CQ-DST-003):

```text
Bad:  "fetchUser(id): id - the user id. returns - the user."
Good: "fetchUser(id): user by id, or null when no such user exists.
       Throws on a malformed id; does not create one."
```

Language conventions differ: follow the convention already in the file; never translate one
language's doc style into another file.

## Comment styles by modality (editorial)

The same added-fact test applies in every comment form; forms differ only in syntax.

| Modality | Forms | Note (editorial) |
| --- | --- | --- |
| Line | `//`, `#`, `--`, `%`, `;`, `;;` | One fact per line group; attach to the line or block below |
| Block | `/* … */`, `<!-- … -->`, `<# … #>`, `{- … -}`, `(* … *)`, `#= … =#` | Multi-line rationale spanning a region |
| Nested block | Rust/Swift/Kotlin/Scala/Dart/Nix `/* /* … */ */`, Haskell `{- {- … -} -}`, OCaml `(* (* … *) *)`, Julia `#= #= … =# =#`, PowerShell `<# <# … #> #>` | Nesting is allowed in these languages; keep the outermost close honest |
| Long bracket | Lua `--[[ … ]]`, `--[==[ … ]==]` | Region rationale, not decoration |
| Whole-line block | Ruby `=begin` / `=end`, Perl POD (`=pod`, `=head…`) closed by `=cut` | Follow the file's RDoc/POD convention |
| PHP context | `//`, `#`, `/* … */` only inside `<?php … ?>` | Inline HTML outside the tags is not code commentary |
| Escaped-quote strings | SQL `'it''s …'`, C# verbatim `@"say ""hi"" …"` | A doubled quote inside such a string is text, not a terminator or a comment |

## Doc conventions by language (editorial)

| Language | Doc convention |
| --- | --- |
| TypeScript / JavaScript | JSDoc / TSDoc (`/** … */`, `///`) |
| Python | Docstrings (PEP 257 triple-quoted strings) |
| Go | Doc comments (plain `//` attached above the declaration) |
| Rust | `///` outer docs, `//!` inner docs |
| Java | Javadoc (`/** … */` with `@param`/`@return`/`@throws`) |
| C# | XML doc comments (`///` with `<param>`, `<returns>`) |
| Kotlin | KDoc (`/** … */`) |
| Swift | Markup doc comments (`///`) |
| PHP | DocBlock (`/** … */` with `@param`/`@return`) |
| Ruby | RDoc (`#` above, or `=begin`/`=end`) |
| Lua | `---` doc comments above the definition |
| Haskell | Haddock (`\|` line prefix, `{- \| … -}`) |
| C / C++ | Doxygen (`/** … */`, `///`, `//!`) |
| Objective-C | Doxygen (`/** … */`, `///`) |
| Dart | Dartdoc (`///`, `/** … */`) |
| Elixir | ExDoc (`@doc` / `@moduledoc` strings above the definition) |
| Scala | Scaladoc (`/** … */`) |
| Perl | POD (`=begin`/`=pod` … `=cut` blocks, `#` comments) |
| R | Roxygen2 (`#'` above the object) |
| OCaml | OCamldoc (`(** … *)` above the declaration, `(* … *)` blocks that nest) |
| PowerShell | Comment-based help (`<# … #>` blocks, `#` comments) |
| Julia | Docstrings (`"""…"""` immediately above the documented object) |
| Zig | `///` above the declaration, `//!` for module documentation |
| Clojure | `;;` / `;` comments; docstring argument in `defn`/`def` forms |
| Shell, SQL, YAML, TOML, INI, HCL, Nix, CSS/SCSS, HTML/XML, Dockerfile, Makefile | Plain comments only (`#`, `--`, `;`, `//`, `/* … */`, `<!-- … -->` per language); no declaration doc convention |

## Surface checklist

Feedback covers the comments of the symbols whose code changed, comments edited directly, and file-level comments.

- CQ-COM-001 — No commented-out code in comments.
- CQ-COM-002 — No decorative banners or author attributions.
- CQ-COM-003 — TODO/FIXME/XXX markers carry an issue or bug reference.
- CQ-COM-004 — The comment adds a fact beyond restating adjacent code.
- CQ-COM-005 — The comment describes the artifact, not the change or session.
- CQ-COM-006 — Symbols named are in the enclosing scope.
- CQ-COM-007 — One fact lives in one place, not docstring and comment both.
- CQ-DST-001 — Docstring updated when identifiers beside it change.
- CQ-DST-002 — Docstring keeps the sections its convention calls for.
- CQ-DST-003 — Docstring adds contract beyond the signature.

## Sources and tiers

Every rule above carries its tier. Supported items cite the exact source; editorial items
are labelled editorial and cite no URL. Thresholds in the catalog are calibrated own
values, never presented as sourced.

- CQ-COM-001 (objective, experimental): EMSE 2023 comment-smell taxonomy https://doi.org/10.1007/s10664-023-10425-5
- CQ-COM-002 (objective, experimental): EMSE 2023 comment-smell taxonomy https://doi.org/10.1007/s10664-023-10425-5
- CQ-COM-003 (suspect, guidance): Google Python Style Guide §3.12 TODO bug reference https://google.github.io/styleguide/pyguide.html#312-todo-comments
- CQ-COM-004 (suspect, experimental): EMSE 2023 https://doi.org/10.1007/s10664-023-10425-5 + CRAIC https://arxiv.org/abs/1806.04616
- CQ-COM-005 (suspect, editorial): Google style timeless documentation https://developers.google.com/style/timeless-documentation
- CQ-COM-006 (suspect, experimental): EMSE 2023 Non-Local comment smell https://doi.org/10.1007/s10664-023-10425-5
- CQ-COM-007 (suspect, editorial): Google docguide API-contract-vs-why split and "Duplication is Evil" https://google.github.io/styleguide/docguide/best_practices.html
- CQ-DST-001 (suspect, experimental): outdated comment detection https://arxiv.org/abs/2403.00251
- CQ-DST-002 (suspect, editorial): Google API reference comments https://developers.google.com/style/api-reference-comments require params/returns/exceptions universally; sibling inference and the two-sibling threshold are our editorial operationalization.
- CQ-DST-003 (suspect, editorial): CRAIC https://arxiv.org/abs/1806.04616 Javadoc-tags-more-predictable finding + Google tech writing sample code https://developers.google.com/tech-writing/two/sample-code

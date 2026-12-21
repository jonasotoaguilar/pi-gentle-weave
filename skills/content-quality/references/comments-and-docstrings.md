# Comments and docstrings

Code comments are the whole scope of this skill: inline, block and doc comments in any
language.

Comments are for both human and agent readers. Default to none unless the fact is
non-self-explanatory (vendor consensus: the OpenAI Codex instructions template).
Explain why, a constraint, or an invariant — not what the code already says. Code and
tests outrank comments (never "fix code to match a comment"): a stale or unverifiable
comment is a defect — update or delete it in the same change (vendor: Anthropic Claude
Code best practices; practitioner rule "a stale comment is a bug"). Carry no
TODO/FIXME/XXX/HACK markers in code (convert to a tracked issue), and no fragile
path/symbol references that rot when files move. One home per fact. Narrow public-API
exception: a one-line purpose doc is welcome, with no `@param` repeating types.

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
| `// TODO fix this later` | Deferred-work marker left in code (CQ-COM-003) | Do the work, or track it in an issue and remove the marker |
| `// Fixed the crash reported yesterday; as requested, now we retry` | Change/session narration (CQ-COM-005) | `// Retry once: the first attempt can race store creation` |
| `// See handleLegacyImport in the old parser module`, `// See src/old.ts` | Names a symbol outside scope, or a path that no longer exists (CQ-COM-006) | Name an in-scope symbol or existing path, or state the fact without the distant reference |
| Docstring and inline comment both say "timeout is 30 s" | Same fact, two homes (CQ-COM-007) | Keep it in one place; the other omits it |
| Inline comment left unchanged while the code beside it changes | May now be stale (CQ-COM-008, info) | Verify it still matches; update or remove it in the same change |
| `// handle the empty case (S5)` | Planning id cited inline; it only means something beside its document (CQ-COM-009) | `// Handle the empty case before returning: a missing entry dereferences nothing` |

## Docstring contracts

A docstring earns its place with contract information the signature cannot carry:

- parameters: meaning, range, unit, format, default behaviour;
- returns: meaning, and what empty/null/none cases mean;
- errors: which failures are thrown/raised and when;
- side effects, ordering and preconditions a caller must respect.

Stay in step with the code beside it: when identifiers change, update the doc or remove the
stale part (CQ-DST-001); likewise verify an inline comment beside changed code in the same
change (CQ-COM-008, info). Narrow public-API exception: a one-line purpose doc is welcome,
and `@param`/`@return` entries should state meaning, range, or unit — never merely repeat
the declared types. A one-line-per-parameter restatement of the signature with no contract
information is noise (CQ-DST-003):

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
- CQ-COM-003 — No TODO/FIXME/XXX/HACK markers: do the work, or track it in an issue and remove the marker.
- CQ-COM-004 — The comment adds a fact beyond restating adjacent code.
- CQ-COM-005 — The comment describes the artifact, not the change or session.
- CQ-COM-006 — Symbols named are in scope and paths named exist.
- CQ-COM-007 — One fact lives in one place, not docstring and comment both.
- CQ-COM-008 — (info) A comment beside changed code is verified, updated, or removed.
- CQ-COM-009 — No planning ids or PRD section references inline; the feature document or the PRD already explains them.
- CQ-DST-001 — Docstring updated when identifiers beside it change.
- CQ-DST-003 — Docstring adds contract beyond the signature.

## Sources and tiers

Every rule above carries its tier. Labels: vendor = vendor guidance; practitioner =
practitioner practice; experimental = a study or preprint; editorial = our own
operationalization. Supported items cite the exact source; editorial items are labelled
editorial. Thresholds in the catalog are calibrated own values, never presented as sourced.

- CQ-COM-001 (objective, experimental): EMSE 2023 comment-smell taxonomy https://doi.org/10.1007/s10664-023-10425-5
- CQ-COM-002 (objective, experimental): EMSE 2023 comment-smell taxonomy https://doi.org/10.1007/s10664-023-10425-5
- CQ-COM-003 (objective, editorial): practitioner rule — do the work or track it in an issue and remove the marker; agent-generated markers are inventoried in MSR 2026 agent SATD (experimental) https://doi.org/10.1145/3793302.3793588 (editorial operationalization: flag every marker, no vendor mandate)
- CQ-COM-004 (suspect, experimental): EMSE 2023 https://doi.org/10.1007/s10664-023-10425-5 + CRAIC https://arxiv.org/abs/1806.04616 + Tsvetkov & Kipnis 2026 (experimental) https://doi.org/10.5281/zenodo.24660207 — generated comments that restate inferable code do not beat controls and pay token cost
- CQ-COM-005 (suspect, editorial): practitioner practice — describe the artifact, not the change; Google style timeless documentation https://developers.google.com/style/timeless-documentation
- CQ-COM-006 (suspect, experimental): EMSE 2023 Non-Local comment smell https://doi.org/10.1007/s10664-023-10425-5 + practitioner path-rot (a stale path reference is read as fact by the next reader)
- CQ-COM-007 (suspect, editorial): Google docguide API-contract-vs-why split and "Duplication is Evil" https://google.github.io/styleguide/docguide/best_practices.html
- CQ-COM-008 (suspect, editorial): fresh editorial operationalization of stale-comment risk backed by ASE 2026 "When Comments Mislead" (experimental) https://doi.org/10.1145/3832783.3834359 and outdated-comment detection https://arxiv.org/abs/2403.00251; delivered as an info reminder only
- CQ-COM-009 (suspect, editorial): Google style timeless documentation https://developers.google.com/style/timeless-documentation — a planning id only means something beside the feature document or PRD that defines it, so it is not durable inline
- CQ-DST-001 (suspect, experimental): outdated comment detection https://arxiv.org/abs/2403.00251 + ASE 2026 "When Comments Mislead" https://doi.org/10.1145/3832783.3834359 + Kang 2024 (experimental) https://arxiv.org/abs/2406.14836 (~1/5 of generated comments demonstrably inaccurate)
- CQ-DST-003 (suspect, editorial): CRAIC https://arxiv.org/abs/1806.04616 Javadoc-tags-more-predictable finding + Google tech writing sample code https://developers.google.com/tech-writing/two/sample-code

### Consensus sources behind the principles

- OpenAI Codex instructions template (vendor): https://github.com/openai/codex/blob/rust-v0.114.0/codex-rs/core/templates/model_instructions/gpt-5.2-codex_instructions_template.md
- Anthropic Claude Code best practices (vendor): https://www.anthropic.com/research/claude-code-best-practices
- Google Gemini code-review style-guide example (vendor): https://docs.cloud.google.com/gemini/docs/code-review/style-guide
- Tsvetkov & Kipnis 2026 (experimental): https://doi.org/10.5281/zenodo.24660207
- CodeCrash (experimental): https://arxiv.org/abs/2504.14119
- Sabetto (experimental): https://arxiv.org/abs/2506.11007
- When Comments Mislead, ASE 2026 (experimental): https://doi.org/10.1145/3832783.3834359
- Kang 2024 (experimental): https://arxiv.org/abs/2406.14836
- MSR 2026 agent SATD (experimental): https://doi.org/10.1145/3793302.3793588
- werf AGENTS.md (practitioner): https://github.com/werf/werf/blob/main/AGENTS.md
- plan-forge clean-code instructions (practitioner): https://github.com/srnichols/plan-forge/blob/master/.github/instructions/clean-code.instructions.md
- VergeOps (practitioner): https://vergeops.com/articles/commenting-code-for-ai-agents/
- Newell (practitioner): https://dev.to/newellpaul/comments-considered-harmful-3oc2
- Zhao (practitioner): https://spinsirr.github.io/blog/why-agents-make-stale-comments-expensive/
- Walczak (practitioner): https://dawid-aleksander-walczak.com/blog/ban-comments-in-agent-written-code/

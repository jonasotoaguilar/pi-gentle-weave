---
title: Content Quality — deferred scopes
owner: TBD
sources:
  - lib/content-quality/policy/catalog.ts
  - skills/content-quality/**
verified: e011f95
status: current
---

# Content Quality — deferred scopes (not implemented)

This note preserves, for possible future work, the material removed when the module was
narrowed to code comments only (`comment` and `docstring` surfaces, CQ-COM-001..007 and
CQ-DST-001..003 in `lib/content-quality/policy/catalog.ts`). Nothing below is implemented:
no rules, surfaces, references, fixtures or detectors exist for these scopes. Each section
records the audit verdict and its citation URLs so a future scope can be reintroduced only
with its evidence intact.

## User-facing text — deferred

UI/TUI copy and user-read error/feedback text were consolidated into one transversal
`user-text` surface with rules CQ-TXT-001..006 (internal leak, raw error interpolation,
unfilled placeholder, failure message without cause or next step, terminology consistency,
casing consistency), then deferred. Audit corrections to keep:

- Error anatomy split: describe-the-problem + remedy is sourced (NN/g + WCAG); the
  why-it-matters / what-is-unaffected / way-out parts were module anatomy (editorial),
  not a sourced five-part rule.
- Unfilled placeholders: editorial only; no Microsoft source supports that rule.
- Localization: concatenation and expansion claims must stay qualified, not absolute.
- UI labels: verb-first labels and short (roughly 2–4 word) label guidance are NN/g
  guidance; sentence-case vs title-case is a project-declared preference (GOV.UK vs
  Microsoft), never a universal default.

Citations: NN/g heuristic 2 https://www.nngroup.com/articles/ten-usability-heuristics/ ·
NN/g error guidelines https://www.nngroup.com/articles/error-message-guidelines/ ·
NN/g UI Copy https://www.nngroup.com/articles/ui-copy/ · GOV.UK writing for user interfaces
https://www.gov.uk/service-manual/design/writing-for-user-interfaces · WCAG 3.3.1
https://www.w3.org/WAI/WCAG22/Understanding/error-identification.html · WCAG 3.3.3
https://www.w3.org/WAI/WCAG22/Understanding/error-suggestion.html · Google tech-writing
error messages https://developers.google.com/tech-writing/error-messages · Microsoft writing
style (capitalization only) https://learn.microsoft.com/en-us/windows/apps/design/style/writing-style

## CLI text specifics — deferred (project-specific)

CLI-specific conventions (help completeness against declared flags, stdout/stderr split,
exit codes, "one or two sentences" help phrasing) were screened out as specific to projects
that ship a CLI. The "one or two sentences" number was unsourced. General user-read error
guidance above still applies to thrown/stderr error strings if this scope returns; CLI
conventions themselves belong in the owning project's own docs.

## Agent-facing text — deferred (project-specific)

Agent tool descriptions/results and model-read conventions (guard/refusal formulas, byte
budgets, availability-gated publication) were removed as project-specific knowledge. What
was learned and deliberately not copied: narrowest-layer placement, schema over description,
never advertising what cannot be called, and a refusal formula of what was refused + why +
exact next action + what stayed unchanged. The audit also found "One tool, one job"
contradicted by consolidation advice. This knowledge stays in its owning project's docs.

## Docs (README, ADR, guides) — owned elsewhere

Project documentation was removed because the repository's `architecture-docs` skill and
docs conventions already own it (templates for README/ADR/guides), so duplicating rules here
would only drift. Nothing to reintroduce here unless that ownership changes.

# Content Quality skill sources

Maintainer evidence record for the rules in `skills/content-quality/SKILL.md`. The skill itself
carries only the rules the agent applies; the citations and evidence tiers live here, out of the
agent-loaded context.

## Sources and tiers

Every rule in `lib/content-quality/policy/catalog.ts` carries its tier. Labels: vendor = vendor
guidance; practitioner = practitioner practice; experimental = a study or preprint; editorial =
our own operationalization. Supported items cite the exact source; editorial items are labelled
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
- CQ-COM-010 (suspect, editorial): Google style timeless documentation https://developers.google.com/style/timeless-documentation — a future-intent placeholder describes intent, not current behavior
- CQ-COM-011 (suspect, editorial): practitioner practice — a check suppression without a stated reason hides what it silences from the next reader (editorial operationalization: flag suppressions carrying only rule codes)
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

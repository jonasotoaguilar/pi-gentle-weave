# pr_publish resolves the strategy from the active mode

Feature: `pr-strategy-default`. Base `main` (`485de41`); the ODD route creates the worktree and branch.
The pr-strategy mode decides the strategy at the tool layer; `strategy` becomes optional and no non-ask mode needs a model question.

## Specs

- **S1** — `pr_publish` accepts an omitted `strategy`. When omitted, after resolving the effective cwd and active mode, it selects the strategy itself: `single-pr` mode → `single-pr`; `stacked-main` → `stacked-to-main` for a proven chain candidate (`>2` commits AND `>400` authored changed lines, lockfiles excluded), else `single-pr`; `feature-main` → `feature-branch-chain` for a proven candidate, else `single-pr`; `ask` mode resolves `single-pr` for a proven non-candidate and refuses a proven candidate with a clear message that the caller must choose with the user and pass one of the three strategies. Unknown candidacy in a mode that must resolve fails closed without mutation.
- **S2** — An explicit `strategy` keeps its current validation and mode-candidacy refusal behavior. Body rules apply to the resolved strategy (`single-pr` and `feature-branch-chain` require the two-part body; `stacked-to-main` ignores it). Refusals happen before any git/gh mutation.
- **S3** — The `pr_publish` definition (description, guidance, schema) states `strategy` is optional and the active `pr-strategy` mode applies when omitted (ask mode requires passing one chosen with the user). The pr-strategy skill describes the same contract in its Fields/Execution Steps while keeping its mode table and the 4000-byte budget.
- **S4** — Tests cover omitted strategy in `single-pr`, `feature-main` (candidate and non-candidate), `stacked-main`, and `ask` modes, candidacy-unknown failure in a chain mode, explicit strategy regressions, body requirements for the resolved strategy, and the skill content contract; README and PR-publishing docs mention the optional strategy.
- **S5** — The general `llm-design` skill (`docs/skills/llm-design/SKILL.md` and its references) is corrected at the root for the class of failure that produced this defect: it applies to every LLM surface (not just skills), and it requires moving deterministic choices into the tool/schema/handler (defaults, validation, refusal) instead of patching a model failure with a new prohibition or reminder line; adding "do not ask/never X" wording without removing the decision is called out as a patch. The local `.agents/skills/llm-design` copy is synced.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Make `pr_publish` resolve strategy from mode when omitted; update schema/description, skill, docs and tests | S1-S4 | worker | 72add95, 8c7d5a4 |
| T2 | Correct the general llm-design skill at the root (owner-layer rule, no symptom-patch wording, applies to every LLM surface) and sync its references/local copy | S5 | worker | 72add95, d43ff6e |

## Log

- **L1** (user): "espera, pero pusiste como un parche no solucion, que dice la skill de llm? la leiste, que chucha. pusiste un parche diciendole no preguntes, no solucion y reddacion general"
- **L2** (diagnosis, llm-design): the mode injection worked (`mode active: feature-main` arrived via the read result), but strategy selection still lived with the model and the orchestrator Ask rule competed with the skill table. Applying llm-design (narrowest layer reaching the decision: schema/tool over prompt; put constraints at the decision point; do not rely on generic "don't ask" prose): move the mode→strategy resolution into `pr_publish` itself so non-ask modes never need a model or user decision; keep explicit strategy for `ask` mode and backwards compatibility. The skill only documents the tool contract.
- **L3** (user): "arregla la wea y la skill llm porque como me haces siempre eso de parches puntuales en vez de solucion y correicon generenal, para la raiz no un parche para el caso especifico, que la skill no l odecia? no es solo para las skills es pera todo"

- **L4** (evidence): T1/T2 committed in `72add95`. Tests: focused 67 passed with RED 17 failed / 50 passed before implementation; full suite 210 files / 2787 tests passed; typecheck and npm run lint exit 0. Skill budgets: llm-design 3982 B <= 4000 B, pr-strategy 3850 B <= 4000 B. Local `.agents/skills/llm-design` copy synced separately (gitignored). Risk: item 3.

- **L5** (evidence, verifier round 1 + fixes): Verifier on `d45add8` found S1 met, S2/S3/S4/S5 unmet. Fixes: `8c7d5a4` rejects explicit malformed strategy (`null`/0/empty) with the baseline error, restores explicit body-before-workspace precedence and adds the independent regression suite; `d43ff6e` makes ask mode resolve single-pr for a proven non-candidate and refuse only a proven candidate, documents unknown-candidacy fail-closed on the tool surface and the skill-read live mode pointer, restores llm-design precision plus fixes tools reference override wording, adds per-reference tests and ask/malformed/precedence tests. Suite 211 files / 2805 tests passed; typecheck and lint exit 0; skill budgets llm-design 4000 B and pr-strategy 3954 B. Re-verification requested.

- **L6** (evidence, verifier round 2 + fixes): Verifier on `8706b22` found S1/S2 met; S3 docs asked-only wording + stale comments, S4 independent test missing global mode isolation, S5 llm-design SKILL lost precision qualifiers. Fix in `02d0b5b`: README/docs describe ask non-candidate single-pr and candidate choice, unknown candidacy fails closed for resolving modes; tests/pi/pr-strategy-independent.test.ts isolates PI_WORKSPACES_PR_STRATEGY_FILE in a temp file and restores it; omitted-strategy comments corrected; llm-design SKILL restored load-before-editing, narrowest-layer-reaching-decision, known/unactionable cut, history, structured details/silent truncation, refusal length, bypassable-guard warning while keeping root rule at 3998 B. Suite 211 files / 2805 tests passed; typecheck and lint exit 0. Re-verification requested.

- **L7** (evidence, verifier round 3): Round 3 confirmed persisted config isolation and llm-design qualifiers; sole remaining wording issue was README implying fallback for unknown candidacy. Fixed in `6386f5e`: README states chain mode publishes its chain for a proven candidate and single-pr for a proven non-candidate, unknown candidacy fails closed.

- **L8** (evidence): Restored the cross-model caveat and not-the-prompt qualifier in llm-design SKILL (commit hash in git log) keeping 3996 B; README unknown-candidacy wording fixed in `6386f5e`.

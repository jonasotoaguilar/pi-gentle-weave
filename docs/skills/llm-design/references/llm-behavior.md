# LLM behavior: evidence and diagnosis

Read when a design choice depends on how a model behaves, when diagnosing why a surface fails, or
before adding a rule you cannot test.

## How models pick and act

- Learned habits dominate new tools: models trained on shells reach for bash/grep/cat unless a surface gives a reason and a bridge to the new tool. Treat this as a learned preference, not a fixed law.
- Selection is usually the bottleneck, not capability. A capable specialized tool was left at zero calls in 58% of trials; a separate tool listed first with trigger text and a worked example was called once in 30 cells.
- Same-name replacement stays in-distribution; a new schema or name does not. Renaming a parameter (`to` -> `recipient_id`) cut selection to 1–10%; identical field descriptions removed most of that penalty (schema effects in 23/28 comparisons, median |beta| 3.82 vs 1.48 for the name).
- Model dependence is large: interface wins reverse across models (one file format +10–64 pp on most, -5 pp on one; hiding `grep` hurt one model and helped another). Never extrapolate one run.
- Order is a tie-breaker, not a lever: names-only first-listed was chosen 79–96%, but one model only 21% first-slot in a neutral list.
- Instruction hierarchy is imperfect: conflict accuracy fell 91.9 -> 70.0 and 85.9 -> 30.7 across models; instructions buried in tool descriptions were followed only 38–54% of turns.
- More context can hurt: raw callers/callees added 94–102% tokens and cut detection 25%; relevant structured context recovered it.
- Instruction stacking collapses: prompt plus guard additions gave no gain in turns or accuracy on a tested model. Change one factor at a time.

## Strictness, examples, placement

- Soft wording ("prefer", "ask first") is weak. A strict rule ("NEVER use bash cat, grep, rg, sed, find, ls, awk to read source; bash only for builds, tests, git, running programs") plus bridge examples raised intended-tool calls 27/2 cells -> 105/8 cells (same ceiling, 1 rep, directional) with little prompt cost (~800 B), but did not make calls fewer or cheaper (65 calls in one cell). Add strictness only when it closes a real bypass; "MUST use X" drops when the task can finish without X.
- Strictness without bridge examples and output discipline raises calls, not efficiency: the model re-enumerates to verify.
- Prohibition-only fixes ("do not ask", "never X") that leave a deterministic choice with the model are patches: the choice still competes with every other instruction, so the failure recurs in another wording. Removing the decision — resolving it in the tool/schema/handler from config/state, refusing when its inputs are unknown — holds regardless of phrasing or model.
- Examples: rule presence +54.2 pp, trigger phrase +17.6 pp, worked example +26.9 pp (post hoc). Keep 0–3 concise examples in the stable prefix; conditional per-mode examples cost extra turns.
- Tool-local redirect beats a global prompt section: rewriting the redirect in the tool's own description/guideline cut terminal file-reads from 57% to 17%/0%, while a global prompt section failed.
- Workflow playbooks are the strongest selection lever and the most dangerous: they lifted adoption 0 -> 20+ calls and caused verified failures when they told the model to trust results unchecked. Scope trust ("complete within scope, stop") and keep verification out of the prompt.

## Guards and steering

- Guards on one tool are routed around: one audit saw 398 bash calls vs 8 writes behind edit-tool guards. Only a guard inside the interpreter is un-routable. Blocking the first bash left 24 bash calls after 6 blocks.
- Never block a native tool to force adoption of another: blocked runs took 200–239 s vs 55–77 s unrestricted.
- A read-gate that never matched a real call engaged 0 times in 39 cells — delete guards nobody hits.
- Drift nudges were neutral or slightly cheaper; reminders are weak, non-blocking, one-shot.
- A single-line description change swung two cheaper models 78% -> 98% and 85% -> 100% while others stayed 100%; small edits matter more than large prompts on weaker models.

## Output and cost

- Bytes saved is not cost saved: -38% tokens came with +6.8% cost and exact-patch 27/40 -> 15/40; compact notation -18% tokens and -9 pp accuracy with cascading parse failures.
- Injected retrieval cut searches 18–34% but raised cost 33–42% with no gain.
- Silent truncation fails: 36.8% never fetched the rest, 85.8% of those answered anyway. Give a recoverable handle plus the exact way to fetch more.
- Freeze the prompt prefix (tool order, schemas, descriptions, system) at turn 0; rewriting mid-session invalidates the cache. Invalidating a 100k prefix costs ~115k token-equivalents while 1k cached tokens save ~100/turn.
- Put structured fields in `details` (ok, code, id, path, status, action); prose carries the decision and next action only.

## Diagnosis

| The model... | Fix in |
| --- | --- |
| never calls the tool | description or guideline, strict rule with bridge example, schema names — not a global prompt section |
| calls it wrong | schema, then a cheat-sheet call in the skill |
| re-verifies after a call | decisive stop signal in the output |
| ignores a rule | move it to the decision point; make it strict only if it closes a bypass |
| asks the user, or re-derives, a choice config/state already determines | tool/schema/handler resolves it (default, validation, refusal before mutation); wording documents the contract, it does not carry the choice |
| bypasses a guard | the owning surface, not a broader block |

## What not to do

- No politeness filler, hedging, metaphors, ALL-CAPS body, or story about why the feature exists.
- No prohibition without the allowed alternative; no doubled negatives.
- No prohibition/reminder patch for a deterministic choice the tool, schema or handler can resolve from config/state — that is a patch, not a fix.
- No schema field values or help text copied into a skill or guideline.
- No rule repeated across surfaces; the second copy costs tokens and dilutes authority.
- No uncallable capability advertised; no error without the concrete next action.
- No global prompt section for what belongs to one tool; no pre-call guard where another tool can do the job.
- No invented triggers, policies or facts; mark ambiguity for the human instead of guessing.

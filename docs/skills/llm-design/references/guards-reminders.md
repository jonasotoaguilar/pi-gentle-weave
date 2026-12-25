# Guards, reminders and adoption

Read before adding a hook, block, nudge or steering message, or when a model keeps bypassing a surface.

## Decide the mechanism

| The failure is | The mechanism |
| --- | --- |
| model must derive/choose something config/state already determines | resolve it in the tool/schema/handler (default, validation, refusal); a prohibition/reminder line alone is a patch, not a fix |
| model never picks the tool | tool description or guideline, strict rule with bridge example, schema names — not a global prompt section |
| model calls it wrong | input schema, then a cheat-sheet call in the skill |
| model calls it then re-verifies | decisive stop signal in the output |
| model ignores a soft rule | move the rule to the decision point; make it strict only if it closes a real bypass; if the rule restates a choice the tool can make, move the choice into the handler, not the wording |
| model must never do X, with no alternative | block on the un-routable path with a refusal and next action |
| model checks X too late | gate until the skill is read; reminder after the call |
| one-shot correction after the fact | non-blocking steering message, once |

- A prohibition or reminder ("do not ask", "never X") added while the decision stays with the model is a patch, not a fix. If config/state determines the choice, the handler resolves it; wording then documents the contract only.
- A guard owns an invariant, not teaching. If another tool can accomplish the same action, the guard is routed around (measured: 398 bash calls vs 8 writes behind edit guards; blocking the first bash left 24 bash calls after 6 blocks). Put the rule in the surface that owns the choice, or enforce where no alternative exists.
- Never block a native tool to force adoption of another; blocked runs took 200–239 s vs 55–77 s unrestricted.
- Do not guard what no real call hits: a read-gate that never matched a call engaged 0 times in 39 cells and was removed.

## Guard and refusal quality

- Refusal text: what was refused with the concrete object/path/id, why as a fact, the exact next action last, what stayed unchanged or still works (2–4 short sentences, <= ~60 words, stable prefix).
- State the preserved outcome and test it: unchanged file/index/branch, and the allowed parallel case still works on another branch, worktree, role or path.
- Scope tests: allowed on the cases that must stay allowed, blocked on the one case that is refused. Keep pure decision logic separate from prose; machine fields in `details`.
- Fail open: a hook or reminder failure never alters the tool result it observed.

## Self-limiting hooks

- Pre-call block: refuse the matching call once with the reminder and settle on success; never block the same call forever.
- Read gate: block every call to the named tool until the skill is read; verify the read landed (a path checklist alone can be gamed by a read that never lands).
- Post-call or prompt-triggered reminder: non-blocking steer, one actionable line.
- Delegated child sessions run non-prompt hooks only; prompt-triggered hooks stay in the primary session.

## Reminders and steering

- Reminders are weak: a drift nudge was neutral or slightly cheaper. Use one for a one-shot state correction, not to teach a rule.
- One line, non-blocking, once per session or trigger; say the actionable fact, not the policy again.
- Never repeat a static rule on every completion or call: it burns tokens and buries the action.

## Adoption measurement

- Adoption is the frequency of the intended call per task; efficiency is turns, cost, tokens and success together. Track both: a strict rule raised desired-tool calls from 27/2 cells to 105/8 cells with higher cost and no fewer turns until outputs carried a stop signal.
- Keep the strict rule short, byte-stable every turn, and gated on the tool being declared; freeze the prefix so caching holds (invalidating a 100k prefix costs ~115k token-equivalents).
- Test one change at a time. Stacking prompts and guards gave no gain in turns or accuracy on a measured model and added failure modes.
- Re-run the adoption check after any tool-surface change; one model's adoption swing does not transfer to another.

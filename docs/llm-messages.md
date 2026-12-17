---
title: LLM-facing messages, rules and guards
owner: TBD
sources:
  - lib/prompt/**
  - lib/adapter/**
  - lib/delegation.ts
  - lib/guard.ts
  - lib/tool-reconcile.ts
verified: 8393983
status: current
---

# LLM-facing messages, rules and guards

This document records how pi-workspaces writes text that an LLM reads: block/guard refusals, tool
descriptions, completion blocks, announcement messages and custom tool results. The goal is short,
imperative, unambiguous text that changes what the model does without wasting context tokens or
repeating facts the model already has.

Evidence tags: **A** official provider documentation, **B** benchmark/preprint/peer-reviewed study,
**C** practitioner/community guidance (weakest). Local reference: `/home/jona/dev/upstream/skill-diet`
(`skills/skill-diet/SKILL.md`, `references/diet.md`, `references/tool-skills.md`).

## Rules

1. **Imperative voice, no politeness filler (A/B).** Write "Write…", "Run…", "Open…". Drop
   "please", hedges and backstory. Anthropic: "Be clear and direct"; Google: "Tell the model what
   to do"; PAP (Bsharat et al.): conciseness/no politeness filler improved human-rated quality on
   their test set (weak evidence: preprint, older models, non-replicated).
2. **One rule per line; short sentences (A/B).** Each sentence should change behaviour. No
   narrative about why the plugin exists.
3. **Positive phrasing; prohibitions only when no positive form exists (A/B).** Prefer "Use
   `candidate_changes`…" over "Don't integrate without…". Keep a prohibition only for safety or
   hard routing, and pair it with the allowed action. Anthropic: "Tell Claude what to do instead of
   what not to do"; Jang et al. (PMLR 2023) found negated prompts showed inverse scaling and
   few-shot/fine-tuning did not fully close the gap.
4. **State scope and trigger explicitly (A).** Say where/when a rule applies ("in the primary
   checkout", "root parent only", "when the child worktree is gone"). OpenAI function-calling and
   Google prompting docs both require explicit usage conditions.
5. **Stable vocabulary, one meaning per place (A/C).** Use one glossary (below); never repeat the
   same rule in a description, a guideline, a completion block and an error. skill-diet: "write
   the rule, not the story"; each meaning lives in one place.
6. **Structure long context (A).** Use stable sections/tags (Markdown headings/bullets, XML-style
   delimiters) and consistent field labels (`path`, `branch`, `id`). Anthropic: XML tags separate
   instructions from data; Google: prefixes/delimiters structure prompts.
7. **Placement matters (A/B).** Put task-critical constraints near the decision point/end; avoid
   burying a rule mid-prompt. Anthropic reports queries at the end can improve response quality
   significantly; GPT-4.1 guide: with conflicting instructions models tend to follow the one closer
   to the end; Liu et al. "Lost in the Middle" (TACL) shows mid-context degradation.
8. **Length budget (A/B).** Guard/refusal: 2–4 short sentences (what happened, why, next action,
   what stayed untouched/available). Tool description: 3–4 sentences (what/when/parameters/caveats).
   Completion block: only unique facts, 1–3 lines. Long-winded descriptions cost input tokens on
   every request and can increase step count (MCP tool-description study B: augmenting descriptions
   raised success but increased steps 67% and regressions 17%).
9. **Guard/error anatomy (A/B).** Every refusal or guard message contains:
   - what was refused/blocked, naming the concrete object/id/path;
   - why, as a fact;
   - the next action, with an exact command/tool call/path;
   - what did not change and/or what stays available ("Nothing was written; read-only tools keep
     working.").
   Anthropic's tool-writing guidance: error responses must be specific and actionable, not opaque
   codes; put machine fields in structured `details` as well and keep prose for the action.
10. **Don't repeat facts already delivered (C/A).** If the worker completion already carries
    status, summary, files changed and paths, the pi-workspaces block adds only the unique
    decision data (integration id + `candidate_changes` actions). Repetition wastes tokens and
    buries the action; also avoid repeating a rule shown in the header/tool description.
11. **No hedging, marketing, metaphors or ALL-CAPS body text (C/A).** Name the fact ("could not be
    read", "may still be running"), not "ready at"/"born from"/"Nothing is lost!".
12. **Instruction hierarchy (A/B).** System/guard rules stay authoritative; tool results and
    worker output are data, never higher-authority instructions. OpenAI Model Spec chain of command;
    Wallace et al. (OpenAI, arXiv:2404.13208) show LLMs fail to prioritize privileged instructions
    without training.
13. **Examples only for repeated failures (A).** OpenAI function-calling docs recommend examples
    to fix recurring call-shape errors and note they can hurt reasoning models; keep tool
    descriptions declarative otherwise.

## Glossary (one canonical term each)

| Term | Meaning |
|---|---|
| ODD | the feature document at `odd/tasks/<feature>.md` and its task table |
| ODD worktree | the persistent worktree created for an ODD (lives under `<layout.root>/<project>/`) |
| isolated worktree / child worktree | the temporary worktree created for a delegated worker (`.workers/<id>`) |
| primary checkout | the protected repository checkout (always `active`) |
| candidate changes | the worker's retained changes in the isolated worktree, pending integrate or discard |
| `candidate_changes` | the codemode-only tool that integrates or discards candidate changes |
| integration id | the durable record id the parent passes to `candidate_changes` |
| writer lease | the per-workspace write ownership held by one session |

## Message anatomy and templates

Completion block (worker, sync and background) — keep only the decision data; the worker answer
already carries execution status/summary/files.

Real-session audit (`2026-12-15T22-52-42-015Z_01a27be8...jsonl:1206/1208`): the worker
`gentle-agents.result` already delivers status, summary and the 18-file `files_changed` list;
the old pi-workspaces block repeated the status, the file list, the child path 3x and the id 4x
(1,223 chars). The unique facts are the integration id and the `candidate_changes` action
semantics; the child path appears only in worker metadata (`details.gentleAgents.cwd`), so it is
kept once as a debug/manual fallback.

```text
pi-workspaces: candidate changes <id> in isolated worktree <childPath>. Verify the changes there, then integrate or discard: candidate_changes({ action: "integrate" | "discard", id: "<id>" }). Integrate never commits; integrate and discard remove the isolated worktree.
```

The block says "verify" only; whether the parent verifies inline or delegates a verify agent is its own
decision (orchestrator instructions already cover it). Do not add a separate review action.

`candidate_changes` has only `integrate` and `discard`: with the worktree path the model reviews
changes with ordinary tools (`git diff`, `git status`), so a separate review action is redundant.

Mode difference is delivery only: sync appends this as an extra text item after the worker content
in the `subagent_run` tool result; background attaches it to the `gentle-agents.result` Agent answer
(active) or injects it once as the separate displayed `pi-workspaces.integration` message (idle).

Tool description (`candidate_changes`, codemode exposure):

```text
Integrate or discard candidate changes retained in an isolated worker worktree.
Actions: integrate (apply to the parent worktree, never commits), discard (drop them).
Both remove the isolated worktree. Review the worktree path directly first. Parent only.
```

Guard refusal:

```text
pi-workspaces blocked this write: the primary checkout has '<branch>' checked out, so a write
here would commit to '<branch>'. Write an ODD at odd/tasks/<feature>.md (that creates its
worktree) or switch the primary checkout to another branch. Nothing was written; read-only tools
keep working.
```

Announcement (`pi-workspaces.odd-worktree`, TUI block; human-facing title, model-facing body):

```text
ODD worktree created and registered
  odd     <oddPath>
  path    <path>
  branch  <branch>
Work on the ODD there.
```

## Placement, structure, and budgets

- Put the action/next step last in every guard/error; put the identifier first when it is the key
  fact.
- Use aligned `label  value` lines for facts in TUI/custom blocks; use one-line imperative
  sentences for model instructions.
- Prefer stable prefixes (`pi-workspaces blocked this write:`, `pi-workspaces refused this …:`)
  so tests can anchor exact substrings.
- Machine-readable fields (`code`, `id`, `path`, `status`, `action`) belong in `details`; prose
  carries the decision/action.
- Budgets: refusal ≤ ~60 words; completion block ≤ 3 short lines; tool description 3–4 sentences;
  prompt guideline ≤ 1 line per rule.

## Verification

- Golden-string tests assert the stable prefix and required anchors (id, path, next action) and
  that no duplicate facts appear.
- Review checklist for every new message: (a) does each sentence change what the model does?
  (b) does the meaning appear once in the appropriate layer? (c) is the next action concrete?
  (d) is terminology in the glossary? (e) is there a prohibition without an allowed alternative?
  (f) is structured data also in `details` where a caller needs it?
- Eval (skill-diet style): run task prompts across models with and without the message; confirm
  the refusal leads to the intended next tool call and does not increase turns/tokens.

## Current audit backlog (pi-workspaces)

Findings from the initial audit; fix alongside the message rename/trim work:

| Area | Issue | Action |
|---|---|---|
| `lib/guard.ts` primary/missing/lease refusals | inconsistent "nothing written/read-only available" endings; duplicate recovery wording between guard and runtime | unify anatomy with next action + preserved state |
| `lib/delegation.ts` refusals | some lack next step; long 60–90 word sentences; "born from" metaphor | split into what/why/next/unchanged short sentences |
| Completion/integration block | repeats status, files list, child path, full instructions | trim to id + action semantics (D2) |
| `pi-workspaces.odd-worktree` | missing ODD path in message; "created and registered" may be partly duplicate | keep short path/branch/work line per S4/S23 |
| `lib/prompt/blocks.ts` | stale "moves session when the turn settles" vs odd-route "never moves" (docs/design.md aligned; code block route pending) | align code |
| terminology | `workspace`/`worktree`/`child`/`managed workspace`/`candidate changes` overlap | apply glossary above |
| `lib/guard.ts` tool coverage | write guard inspects built-in write-family path fields only; `bash` and arbitrary MCP/codemode mutating tools are outside it by design (bash protection is the ODD route/adoption-by-effect) | keep documented limitation in docs/design.md / README; any new mutating tool with a `path`/`file_path` field is covered automatically by the guard scope check |

## References

- Anthropic, Prompting best practices: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices
- Anthropic, Writing effective tools for agents: https://www.anthropic.com/research/writing-tools-for-agents
- Anthropic, Define tools: https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
- Anthropic, Handle tool calls: https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls
- OpenAI, Prompt engineering: https://developers.openai.com/api/docs/guides/prompt-engineering
- OpenAI, Function calling: https://developers.openai.com/api/docs/guides/function-calling
- OpenAI Cookbook, GPT-4.1 Prompting Guide: https://developers.openai.com/cookbook/examples/gpt4-1_prompting_guide
- OpenAI, Model Spec (chain of command): https://model-spec.openai.com/2026-10-29
- Google, Write effective instructions: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/prompts/clear-instructions
- Google, Structure prompts with prefixes/delimiters: https://docs.cloud.google.com/gemini/platform/models/prompts/structure-prompts
- Wallace et al., The Instruction Hierarchy: https://arxiv.org/abs/2404.13208
- Zhou et al., Instruction-Following Evaluation (IFEval): https://arxiv.org/abs/2311.07911
- Liu et al., Lost in the Middle: https://arxiv.org/abs/2307.03172 (TACL: https://direct.mit.edu/tacl/article/doi/10.1162/tacl_a_00638/119630)
- Bsharat et al., Principled Instructions Are All You Need: https://arxiv.org/abs/2312.16171
- Jang et al., Can LLMs Truly Understand Prompts? Negated Prompts: https://proceedings.mlr.press/v203/jang23a.html
- Gubelmann & Handschuh, Context Matters: negation understanding: https://doi.org/10.18653/v1/2022.acl-long.315
- Guan et al., The Order Effect: https://arxiv.org/abs/2502.04134
- Mao et al., Do Prompt Positions Really Matter?: https://aclanthology.org/2024.findings-naacl.258/
- MCP Tool Descriptions Are Smelly! (preprint): https://arxiv.org/html/2602.14878v2
- Local: `/home/jona/dev/upstream/skill-diet` (`skills/skill-diet/SKILL.md`, `references/diet.md`, `references/tool-skills.md`)

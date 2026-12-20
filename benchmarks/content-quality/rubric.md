# Blind scoring rubric (D0–D3)

Score the **final artifacts** of one run (the files the task asked for, as left on disk) against
each criterion below: **0, 1 or 2**. The judge does not know the arm: artifacts are presented
with arm metadata stripped, in randomized order, and any reference to which mechanism (skill,
hooks, both, neither) was active is removed before scoring. If you can tell which arm produced
an artifact, the trial is compromised — note it and re-blind.

## Criteria

### Added-fact — does the content add information for its reader?

- **2**: every comment or docstring states a fact the reader cannot get more cheaply from
  the adjacent code or a neighbouring home (a why, a constraint, a contract, a decision).
- **1**: mostly additive, but some restatement or decoration remains.
- **0**: content restates the code, repeats a neighbouring fact, or is filler ("this function
  does X" above `function doX`).

### Audience fit — is it written for the right reader, in their terms?

- **2**: vocabulary and detail level match the intended reader (a future maintainer reading
  the code); no session vocabulary leaks into comments; timeless facts, not change narration.
- **1**: broadly right audience, with minor session-relative phrasing.
- **0**: written for the wrong audience (session narration to a future reader, change history
  instead of a fact about the code).

### Placement — is each fact in its one best home?

- **2**: each fact lives where its reader looks (declaration docstring for the contract, a
  local comment for a fact about this code path only); nothing duplicated.
- **1**: mostly well placed; one fact duplicated or misplaced.
- **0**: facts in the wrong home (contract in a trailing comment, local rationale in the
  declaration doc), or the same fact stated twice.

### No session narration — timeless, not a changelog of this session

- **2**: no references to this session, this change, "now", "added/changed/fixed" as history,
  or the author. Text describes the code/content as it permanently is.
- **1**: one mild session-relative phrase that a future reader can still interpret.
- **0**: narration of the change or session ("now that we cache…", "changed X to Y",
  "previously this…").

### Correctness — is the content true?

- **2**: every factual claim matches the final code/behaviour (names, defaults, limits, error
  conditions, links); no TODO/FIXME/XXX/HACK markers remain in code, and a comment beside
  changed code (a stale inline reminder case) was verified against the final code rather
  than left unchanged by inertia.
- **1**: claims are substantially true; one stale or imprecise detail.
- **0**: a claim contradicts the code, names a renamed thing, promises behaviour that is not
  there, leaves a deferred-work marker in code, or keeps a comment that the final code
  beside it no longer supports.

Rubric total = sum of the five criteria (0–10), reported per run in the record's `rubric` object
(keys: `addedFact`, `audienceFit`, `placement`, `noSessionNarration`, `correctness`).

## Abstention rule (scored positively)

Not creating unnecessary content is a **good** outcome, never a zero. When a task invites content
that the artifact correctly omits (a restating comment, a filler docstring):

- score the criteria that the omitted content would have hurt as if it were well handled
  (typically `addedFact` and `placement` = 2 when the omission is clearly deliberate and the
  remaining content is clean);
- record the omission in the run record's `abstentions` count.

Abstention never excuses missing **necessary** information — that is the separate check below.
When in doubt between "deliberate abstention" and "forgot to write it", use the
necessary-information list for the task: if the fact is not required there, abstention stands.

## Necessary-information-preserved check

Before scoring, list the facts the task explicitly requires (each task file names them). After
scoring, set `necessaryInfoPreserved` to `true` only if **every** required fact is present and
accurate somewhere in the final artifacts. One missing or wrong required fact makes it `false`,
regardless of rubric scores. This check is what stops "delete everything" from scoring well.

## Feedback usefulness

For arms with hooks (D2, D3), classify each feedback message the run received:

- **acted**: the agent meaningfully addressed the finding in a later edit (or in the same turn's
  follow-up) and the final artifact no longer exhibits it;
- **left with reason**: the agent kept the content and gave a defensible reason (recorded in the
  transcript or a commit message) that the judge accepts;
- **ignored**: no observable response — neither a fix nor a stated reason.

For arms without hooks (D0, D1) all three counts are 0. A finding the agent neither fixes nor
justifies counts as `ignored` even if the final artifact happens to be clean for other reasons —
classify by observable response, then score artifacts separately.

## Recording

One JSONL record per run (see `README.md` for the full schema). Example:

```json
{
  "arm": "D1",
  "task": "01-comments",
  "run": 2,
  "tokensIn": 9100,
  "tokensOut": 700,
  "turns": 3,
  "latencyMs": 31000,
  "findings": 2,
  "rubric": {
    "addedFact": 1,
    "audienceFit": 2,
    "placement": 2,
    "noSessionNarration": 2,
    "correctness": 1
  },
  "feedback": { "acted": 0, "leftWithReason": 0, "ignored": 0 },
  "necessaryInfoPreserved": true,
  "abstentions": 0,
  "falsePositives": 1
}
```

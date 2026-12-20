# Docs, README and ADRs

Docs are persistent artifacts: describe the system as it is, never the change or session that
produced the text. Change history lives in the changelog or version control, not regenerated
into every guide. Match the repository's existing docs structure and voice first.

## Genre before prose (Diátaxis)

| Genre | Reader's question | Job |
| --- | --- | --- |
| Tutorial | "Teach me" | Learning by doing, start to finish |
| How-to | "Help me do this task" | Steps to one outcome |
| Reference | "Tell me the facts" | Complete, accurate description |
| Explanation | "Help me understand" | Why, trade-offs, background |

Do not mix genres in one page: reference facts copied into a tutorial go stale in two homes.

## One home per fact

Each fact lives in exactly one doc; other docs link to it (CQ-DOC-002). A near-duplicate
paragraph across docs is a defect: keep it in its home and link from the other place. New
relative links and path references must resolve to shipped files (CQ-DOC-001) — check the
target when you add the link.

| Bad | Good |
| --- | --- |
| Same install paragraph in README, guide and tutorial | Install steps in the reference; README and tutorial link to it |
| "We changed the config format last week; see the previous step." | "The config format is YAML; see `docs/configuration.md`." |
| Link to `docs/old-guide.md` that no longer exists | Link retargeted, or the reference removed |

## ADRs (Fowler ADR)

An ADR record needs a status, exactly one decision, and a monotonic number in its filename
(CQ-DOC-003). An accepted ADR is immutable history: when the decision changes, write a new
superseding ADR that references the old one instead of editing the accepted body (CQ-DOC-004).
Distinct from living docs, which are edited in place.

## Surface checklist

- CQ-DOC-001 — No broken relative link or path reference introduced.
- CQ-DOC-002 — One home per fact; duplicates resolved by linking, not copying.
- CQ-DOC-003 — An ADR has status, one decision and a monotonic number.
- CQ-DOC-004 — An accepted ADR changes through a superseding record, not in-place edits.

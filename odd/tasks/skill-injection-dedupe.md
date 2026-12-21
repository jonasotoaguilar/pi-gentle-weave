# Skill injection dedupe by skill name

The content-quality skill injector must not add a second bullet when the parent handoff
already lists the skill under a path that the launch rewrite moved to the child worktree.

## Specs
- S1: When a worker delegation prompt already lists the skill in its `## Skills to load before work` section — under any path, bare or backticked, including a path rewritten to the isolated child worktree — the injector returns the prompt unchanged (no second bullet).
- S2: Skill identity is the skill name: the directory holding `SKILL.md` (for `content-quality`, `skills/content-quality/SKILL.md`), because the parent's available skills cannot hold two skills with the same name. A bullet for a different skill name is not treated as already listed.

## Tasks
- T1 (S1-S2, inline) — dedupe by skill name in `ensureSkillInDelegationPrompt`, add the rewritten-path regression test. Commit 072e8cf (probe worktree feat/skill-injection-probe kept).

## Log
- L1: "si /home/jona/dev/setup/.pi/skills/skills.json las skills estan normalmente en paquetes, en .pi o en .agents esa de avaible skills apunta aca porque tengo el plugin como rerpo. AHi hay un bug, no debio llegar duplicada, se basa en el avaibleskills del padra, no es posible la existencia de 2 skills mismo nombre ahi"

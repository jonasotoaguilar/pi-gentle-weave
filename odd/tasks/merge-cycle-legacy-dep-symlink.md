# Legacy dependency dir linked straight into the primary checkout counts as provisioned

## Specs

- **S1** — A worktree without a provisioning manifest whose configured dependency dir is a single symlink resolving into the primary checkout's same dependency dir (for example `node_modules -> /repo/node_modules`) is structural proof that nothing user-owned lives there: the legacy proof accepts the dependency path and every path that resolves through that link inside the primary's dependency tree, while a root symlink to anywhere else, a foreign link, a real-file copy or a clone/private copy without a manifest keeps failing closed. User: reported roots merged and finished that the cleaner never retired; evidence showed those worktrees carry `node_modules -> <primary>/node_modules`.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Legacy structural proof in `lib/provision/artifacts.ts` accepts a dependency dir whose single symlink resolves inside the primary checkout's dependency dir + tests | S1 | inline | 3a104c2 |

## Log

- **L1** (evidence): after merging the record-based provenance fix (PR #102 tracker), the merge cycle still retired nothing: legacy worktrees (`odd-ws-cpr-fixes`, `chained-pr-skill-cleanup`, `register-candidate-worktrees`) carry `node_modules -> /home/jona/dev/projects/pi-workspaces/node_modules`, and `isLegacySymlinkedDep` rejected a root symlink (it required a real dir whose top-level entries are symlinks into the primary). `content-quality-module` stays blocked by its own ignored user file `docs/research/content-quality-proposal.md` and unmerged branch; parents with pending worker candidates stay blocked by choice.
- **L2** (evidence): fixed and verified. Focused artifacts + merge-cycle 85 tests; full npm run lint (0 errors), npm run typecheck, npm test 170 files / 2060 tests passed. Commit 3a104c2.

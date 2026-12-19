# Stack #73 independent-verifier blocker fixes

Feature: `stack-verifier-fixes`. Branch stack #73 (`feat/odd-shared-symlinks` → … → `docs/odd-backfill-sha`), trunk `main` (`e1bab2b`).

## Layer 1 — shared odd (path: lib/git/local-exclude.ts, lib/lifecycle/odd-shared.ts, lib/bash-writes.ts, lib/lifecycle/workstate.ts, tests/core/lifecycle/odd-shared.test.ts)

- **A1 (S3/S6) exclude rule overridden by project negation**: committed `.gitignore` with `!/odd/` makes Git override the local `/odd/` info/exclude rule. Shared setup currently returns success, `git status --porcelain` shows `?? odd/` and `git add -A` + commit records `odd/tasks` as mode 120000 symlink (same for provisioning `!/deps/`). Fix: after ensuring the local exclude, verify the path is actually hidden by Git (status/check-ignore including negations; no false success). If project/global policy overrides our local exclude and leaves it visible, fail closed with LifecycleError, roll back the symlink/dir/exclude mutation created by this call, leave `.gitignore` byte-identical, and ensure `git add -A` lists no `odd`/symlink (no mode 120000 staged). Regression test: committed `!/odd/`, `ensureSharedOdd({primaryPath:h.repo,workspacePath:ws})` rejects with LifecycleError; `git add -A` and `git ls-files -- odd` empty; `.gitignore` unchanged.
- **A2 (S5) shell-write attribution for existing targets**: `bashWriteTargets("printf text >> odd/tasks/existing.md", linkedWorktree)` still returns the primary path while new targets return the linked path. Both existing and new targets must resolve logically to the addressed worktree's own path (`join(await realpath(ws.path), "odd/tasks", name)`), without switching logic based on existence. Regression test loops existing.md and new.md.
- **A3 (S5/S6) local ignored files hidden by loss reporting**: with shared layout, `collectWorkState(defaultGitOps, ws.path, ws.baseRevision)` reports `notBackedUp` missing worktree-only `odd/local-notes.txt` (baseline reported it). Filter only the shared `odd/tasks` symlink/primary-shared entries, not all `odd/**`; `notBackedUp` must contain `odd/local-notes.txt` and not `odd/tasks`.

## Layer 2 — provisioning safety (path: lib/provision/git-safety.ts, lib/provision/index.ts, tests/core/provision/git-safety.test.ts)

- **B1 (S1/S2) exclude override + rollback**: fixture with committed `.gitignore` `!/deps/`, `provisionWorkspace({sourcePath: repo, workspacePath: ws, dependencyDirs:["deps"]})` must reject (error `code: "git-exclude-failed"`) AND leave no stageable artifacts: after failure `git add -A` must leave `git ls-files -- deps` empty, `.gitignore` byte-identical `!/deps/\n`. Ensure any dependency dirs/symlinks created before the guard failure are rolled back (only paths created by this call) before throwing.

## Layer 3 — `/odd-tracked` (path: lib/odd-tracked.ts, lib/git/local-exclude.ts, tests/pi/odd-tracked.test.ts)

- **C1 literal staging**: Enable uses `git add` pathspecs that expand wildcards and stages symlinks (`note*.md` path stages symlink `note-link.md`; `bracket[1].md` stages symlink `bracket1.md`). Use literal pathspecs (e.g. `git --literal-pathspecs add -- ...`) and never stage symlinks; test expects `git ls-files -- odd` to equal only `odd/tasks/note*.md\n`.
- **C2 policy probes without writes and correct directory/negation semantics**:
  - committed `.gitignore` `/odd/` with no `odd` directory exists yet: `getOddTrackedStatus(repo).state === "never"` and `enableOddVersioning(repo).state === "never"`, `.gitignore` unchanged `/odd/\n`.
  - committed `.gitignore` `!/odd/` with real `odd/tasks/local.md`: `enableOddVersioning` state `"on"` and `git diff --cached --name-only` shows `odd/tasks/local.md\n`.
  - opening status must not remove/write/restore the live exclude rule (no mtime/bytes mutation).
  - unmarked user rules: info/exclude content `# pi-workspaces: shared odd\n/unrelated/\n# user rule\n/odd/\n` must remain byte-identical after Enable (never delete a user `/odd/` or unrelated lines after an orphaned marker); no staged files.
- **C3 cross-worktree shared link exposure**: primary has committed `.gitignore` `/odd/` (policy) and sibling linked worktree has shared `odd/tasks` symlink hidden only by the common marked rule. Enable from primary must return `ok:false`, leave exclude bytes unchanged, and sibling `git status --porcelain` stays empty (never expose/stage its mode-120000 link).
- Regression tests: append verifier-provided 5 tests to tests/pi/odd-tracked.test.ts (literal regular filenames; policy before odd exists; negated rule; orphan marker preserves user rule; linked worktree policy check).

## Layer 4 — workspace panel (path: lib/tui/view.ts, tests/pi/tui/followup.test.ts)

- **D1 unfinished row explicit word**: with filter `all` and a different row focused, a non-selected unfinished row renders color-only `○ paused-work` (no `unfinished` text). Add explicit `unfinished` text/tag to the list row for every unfinished row (not just focused detail chip/header count), keeping theme error role; test non-selected row contains `unfinished`.

## Layer 5 — `/odd` stale worktrees (path: lib/odd-panel/worktree-registry.ts, lib/odd-panel/odd-group.ts, tests/odd-panel/odd-stale-worktrees.test.ts)

- **E1 locked worktrees**: spec S3 requires porcelains `prunable`/`locked` entries excluded; a live `git worktree add --lock` entry still lists its doc (`lib/odd-panel/odd-group.ts:221`). Exclude locked entries from checkouts in every scope (keep parsing carried), add a test fixture with a locked worktree entry/doc excluded.

## Layer 6 — docs/backfill accuracy (path: odd/tasks/skills-panel-design-pass.md, docs as needed)

- **F1 wrong cleanup/close-loss evidence**: `odd/tasks/skills-panel-design-pass.md:23` T3 cites `cc1dff5, fade01f`, neither changes cleanup/removal; `ff00a0b` does. Update T3 Commit cell to include the correct commit(s) (`ff00a0b, fade01f, cc1dff5` as appropriate) keeping SHAs verified ancestors of `origin/main`.
- **F2 docs for behavior changes**: document locked exclusion if applicable and updated exclude verification/rollback semantics where relevant; update this feature doc with per-layer fix evidence and final stack commit SHAs.

## Layer 7 — backfill evidence SHA

- Update `odd/tasks/odd-task-evidence-backfill.md` T1 Commit cell to the final layer-6 docs commit SHA after rebasing.

## Log

- **L1** (independent verifier): stack #73 not ready: (1) committed `!/odd/` or `!/deps/` overrides local info/exclude and stages mode-120000 symlinks; (2) Enable stages symlinks through Git pathspec wildcard expansion; (3) Enable from primary can expose/stage sibling shared `odd/tasks` symlink hidden only by common marked rule; (4) policy probes write exclude on status/open, misread directory-only `/odd/` before dir exists, mistake negation `!/odd/` for policy, and delete unmarked user rules after orphan marker; (5) bashWriteTargets returns primary for existing shared target and workstate hides worktree-only ignored `odd/local-notes.txt`; (6) non-selected unfinished row has no explicit `unfinished` text; (7) locked worktree not excluded per spec; (8) backfill T3 cleanup evidence cites commits that don't touch cleanup/removal (`ff00a0b` does). Tests/typecheck passed otherwise.

## Re-verification blockers (at 70afb5b)

- **B2 provisioning multi-dir rollback**: `dependencyDirs: ["a-deps","deps"]` with committed `!/deps/` rejects git-exclude-failed and removes both dirs, but leaves the earlier `/a-deps/` marker+rule in common info/exclude. Snapshot info/exclude before ensuring any provisioned paths and restore the full snapshot on failure (while still removing created dirs), preserving pre-existing exclude bytes.
- **C4 /odd-tracked directory-only global policy probe**: sibling/linked worktree whose own `core.excludesFile` contains `/odd/tasks/` (directory-only) still has its `odd/tasks` symlink visible (trailing slash does not match symlink). Enable from primary wrongly returned ok:true, removed common rule, sibling showed `?? odd/` and `git add -A` staged mode 120000. Hazard probe must test the exact symlink pathname `odd/tasks` (no trailing slash) / actual visibility, not a directory-slash probe, and refuse leaving exclude intact + sibling clean.
- **F3 docs**: shared-ODD walkthrough `docs/features/odd-worktrees/README.md:55` must mention Git recheck and rollback on project negation; add provisioning multi-path exclude restore and odd-tracked hazard exact-path notes where relevant.

- **L3** (evidence): re-verification blockers fixed: multi-directory provisioning exclude snapshot/restore in `66b13d1`; `/odd-tracked` exact symlink-pathname hazard probe for directory-only policy in `06dad4f`; shared-odd walkthrough/docs updated in layer 6.

- **L4** (evidence): final byte-identity blocker fixed: local-exclude read/write/append/restore use byte-preserving I/O in `14b344f`; B2 regression covers CRLF/no-newline and Latin-1 (`c687eeb`); C4 regression uses true `extensions.worktreeConfig` + worktree-scoped `core.excludesFile` and asserts `git add -A` stages nothing (`6466ff7`, `f655cd7`).

- **L5** (evidence): UTF-8 rule regression fixed: newly appended local exclude rules are encoded as UTF-8 over byte-preserved existing content (`81a202b`), covering non-ASCII dependency basenames (`cf24376` café-deps test); C4 stage check pinned in `f655cd7`; docs state arbitrary pre-call bytes restore plus UTF-8 new rules.

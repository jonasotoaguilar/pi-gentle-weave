# Review hardening: security, resilience, scalability, performance, maintainability, readability

Feature: `review-hardening`. Branch `perf/review-hardening`, worktree `.pi-worktrees/pi-gentle-weave/review-hardening-3c97`, base `main` (`485de41`).
Accepted fixes from the six-axis explorer review; structural refactors and design-heavy items are deferred and listed in the Log.

## Specs

- **S1 (security — git config neutralizers)** — Every git invocation made by the extension through `lib/git/runner.ts`, `lib/chained-pr/runner.ts` and `lib/content-quality/audit-fs.ts` neutralizes repository-configurable hook/helper execution: `core.fsmonitor=false`, a non-existent `core.hooksPath`, `core.pager=cat` and `core.editor=true` are passed as `-c` pairs ahead of the caller's arguments. A planted `.git/config` with `core.fsmonitor=<cmd>` or `core.hooksPath=<dir>` does not execute its command during extension-run git calls.
- **S2 (security — bash write guard)** — `mv -t <dir> <src>`, `mv --target-directory=<dir> <src>`, `mv --target-directory <dir> <src>` and `ln -t <dir> <src>` record the target directory as a write target, so the primary-checkout write guard refuses them exactly like `cp -t`.
- **S3 (security — layout.root traversal)** — A `layout.root` containing a `..` path segment is ignored in favour of the lower layer's value; absolute roots remain supported as documented in `docs/configuration.md`.
- **S4 (security — hook environment)** — A hook child process receives only a minimal allowlisted base environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, `TERM`, `SystemRoot`, `ComSpec`, `PATHEXT`) plus the `PI_WORKSPACE_*` variables from `hookEnvironment`; process secrets such as `ANTHROPIC_API_KEY` or `GH_TOKEN` are not visible to the hook.
- **S5 (security — audit temp file)** — The comments-audit output temp file uses a random suffix and an exclusive-create flag (`wx`) before renaming, so a pre-planted symlink at a predictable name cannot redirect the write.
- **S6 (security — registry permissions)** — Registry state directories are created with mode `0o700` and the SQLite database plus `-wal`/`-shm` siblings and lock files are forced to mode `0o600` (best effort on filesystems that refuse chmod); `:memory:` databases are unaffected.
- **S7 (resilience — process timeouts and abort)** — `runGit`, the chained-PR runner and synchronous `execFileSync` git calls accept and enforce a timeout (default 120 s async, 5 s sync) and async runners accept an optional `AbortSignal`; a timeout/abort rejects with `GitError`; a `git` process exiting before reading stdin does not crash the process with an unhandled EPIPE.
- **S8 (resilience — failed workspace creation)** — When workspace creation/provisioning fails after `git worktree add` created the worktree, the created worktree and the branch created for it are removed best-effort before marking the workspace `failed`; the original error is still reported.
- **S9 (resilience — atomic state writes and lock release)** — Lock files are written to a unique temp file and hard-linked into place (`linkSync`) so a partial lock file is impossible; `releaseAll` releases every handle, collecting errors into one aggregated throw after the loop; `info/exclude` updates and the small toggle JSON files (`content-quality`, `pr-strategy-mode`) are written to a temp sibling and renamed into place.
- **S10 (resilience — completion correlation)** — Registry errors during `correlateCompletion` (including observation and execution-status updates) are caught and reported as a completion-not-retained outcome instead of throwing out of `before_agent_start`, `tool_result` and `message_end`.
- **S11 (performance — panel loader)** — `loadPanel` scans agent-status entries once, runs the independent git status facts in parallel, does not probe unmanaged zero-session worktree rows that a later filter drops, and caches `defaultBranchRef` per repository path.
- **S12 (performance — skills and content quality)** — `updateSkillRegistries` short-circuits when the host skill signature and both registry file mtimes are unchanged; trigger matchers reuse the folded fragments produced at index time; glob patterns are tokenized once at index time; `evaluateToolResult` reads and symbol-scans each changed file once per call.
- **S13 (scalability — discovery, entries, merge cycle)** — Session discovery only reads headers of candidate session groups relevant to the repository/workspaces instead of every session file; per-turn completion scanning starts after a checkpoint instead of rescanning every conversation entry; the merge cycle canonicalizes agent-status cwds once per cycle and bounds cross-project concurrency.
- **S14 (scalability — ODD viewer)** — The ODD viewer caps retained document entries with a small LRU (never evicting the currently displayed document) and memoizes the filtered/sorted row list per query/order/listing identity.
- **S15 (maintainability/readability quick wins)** — ODD lookup failures use distinct messages (`ODD not found: "<name>"`) instead of `Unknown option`; canonical ODD task paths come from one exported owner; text measurement/truncation helpers live in one shared module; `HOOK_NAMES` has one owner; `errorMessage` lives in one shared module; agent/state directory resolution has one owner; the dead export `setOddVersioningEnabled` is removed.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Security fixes: git neutralizers, bash write-guard `-t`, layout.root validation, hook env allowlist, audit temp file, registry permissions | S1-S6 | inline | |
| T2 | Resilience fixes: timeouts/abort, failed-create cleanup, atomic writes, releaseAll aggregation, completion correlation | S7-S10 | inline | |
| T3 | Panel loader performance fixes | S11 | inline | |
| T4 | Skills, triggers and content-quality performance fixes | S12 | inline | |
| T5 | Discovery, entries and merge-cycle scalability fixes | S13 | inline | |
| T6 | ODD viewer LRU and row memoization | S14 | inline | |
| T7 | Maintainability/readability quick wins | S15 | inline | |

## Log

- **L1** (user): "realiza una review de seguridad, legibilidad, escalabilidad, optimizacion, mantenibilidad, resilencia (usa agentes explorer para cada frente), haber si encontramos findings y armar/implementar un plan para resolverlos"
- **L2** (review evidence): six read-only `gentle-ai-explore` agents reviewed `main @ 485de41` (baseline: typecheck, lint, 210 test files / 2772 tests green). Accepted: concrete, verified, contained fixes listed in S1-S15. Deferred: large structural refactors (splitting `install()`, `files-picker-view.ts`, `analyzeTokens`, `openRegistry`, god modules; removing the 27 `@ts-nocheck` files), child-session guard corroboration (S8 of security review, speculative), bash analyzer script-file analysis (documented design residual), retained changesets TTL sweeper (needs a retention design decision), non-Linux stale-owner lease fallback (heartbeat TTL policy), and deriving test constants from owners. Each deferred item has evidence in the six explorer reports summarized in `odd/review-hardening/tasks` memory.

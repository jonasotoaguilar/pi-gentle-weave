# PRD — Pi Workspace Isolation

**Revision:** 7 — standalone product specification  
**Status:** Proposed · **Target:** Pi coding agent extension · **Language:** TypeScript (proposed)  
**Product principle:** Existing delegation systems own orchestration; this extension owns workspace lifecycle and reconciliation.

## 1. Problem and objectives

Concurrent agents sharing a working directory can invalidate one another's reads, overwrite edits, interfere with builds, and make ownership of changes ambiguous. Git worktrees isolate working files but do not by themselves solve dirty-state inheritance, integration, session history, or shared mutable resources.

The extension must protect the primary checkout, transparently isolate write-capable and verification agents, reuse existing delegation tools, and preserve the root agent's exclusive ownership of user-visible commits and publication. Read-only exploration should remain lightweight.

Non-goals: replacing Gentle Shell orchestration, introducing a delegation tool, creating PRs, automatically committing worker changes, promising security sandboxing from Git alone, or implementing a general dependency scheduler.

## 2. Roles and policy

| Role | Workspace | Output | Cleanup |
|---|---|---|---|
| Root session / orchestrator | Persistent managed worktree | User-visible commits | Explicit safe retirement |
| Gentle Shell worker | Private temporary worktree | Uncommitted changeset | After verified reconciliation |
| Gentle Shell verify | Private temporary worktree | Verification report | After result capture; retain on diagnostic policy |
| Gentle Shell explore | Parent workspace, read-only | Exploration report | No worktree created |
| Unknown role | Explicit capability mapping required | Policy-dependent | Policy-dependent |

Classification is deterministic, based on adapter role/capability metadata, not model inference or a name substring. A role with write or test-side-effect capability must be isolated. Unsupported delegation paths must not be advertised as isolated; strict mode blocks detectable unsupported write-capable delegation. Explorer tools must enforce read-only behavior or the adapter must isolate the agent instead. Exploration over a live parent can become stale; it must not be treated as a consistent verification snapshot. A verifier receives the integrated revision it is supposed to test; it must never report a stale verification as current.

## 3. Architecture

- Core: repository identity, workspace registry, snapshots, provisioning, changeset capture, reconciliation, recovery and cleanup.
- Pi integration: startup/resume routing, safe execution boundaries, additive prompt and status notifications.
- Delegation adapter: Gentle Shell is the sole supported integration for the initial release. Keep a modular contract for future adapters; do not implement speculative compatibility. No duplicate delegation tool.
- Resource adapters: optional code-index integration and dependency reuse; generic user hooks.
- Durable state: SQLite registry or equivalent transactional store, plus content-addressed snapshot/changeset storage. SQLite is a proposed implementation choice.

Use stable repository, session, workspace, delegation, attempt, snapshot and integration IDs. Store parent-child relationships, absolute canonical paths, base tree hash, task correlation, lifecycle state, provision manifest and recovery references. Acquire per-repository registry locks and per-parent reconciliation locks across processes. Do not rely on in-process mutexes alone.

## 4. Persistent workspaces, session routing and identity

### 4.1 Startup and ownership

The primary checkout is protected. Opening Pi from the primary checkout starts an unbound, empty conversation and does not create a worktree. The user may browse `/workspace`, resume an existing conversation or select an existing workspace before submitting a prompt. On the first submitted prompt that would start agent execution, hold that prompt, create and provision a provisional persistent workspace, acquire its writer lease, bind the session and rebuild the runtime for its cwd before submitting the prompt exactly once. No model turn, agent tool or agent-side project initialization that can write may run in the primary checkout. Do not replay the prompt after an ambiguous delivery failure. Starting inside an available managed workspace may reuse it; manual workspace creation is immediate and durable even without a session. If Pi cannot safely intercept and defer the first prompt, validate a supported alternative (including eager provisional creation with safe unused cleanup); never silently fall back to the primary checkout. Root workspaces belong to work, not conversations; child workspaces belong to individual delegation attempts. An existing workspace may host multiple historical conversations, but only one active writing session.

Resolve the canonical Git common directory and discover actual worktrees using `git worktree list --porcelain -z`. Maintain a durable repository ID and immutable workspace UUID independent of path, branch, display name and session ID. Do not group unrelated clones by remote URL. Persist creation intent before Git operations, reconcile registry with Git on startup, and recover interrupted creations. Store a workspace-specific identity marker in suitable Git administrative metadata or another validated durable location outside tracked source. Do not rely on names or paths alone. Discover external worktrees and offer explicit adoption; never rename or remove an unmanaged checkout automatically. Detect external moves, branch renames and missing directories; ambiguous identity requires user confirmation.

Registry records include repository ID, workspace UUID, kind, current and previous paths, Git administrative identity, branch/ref, creation base, current recovery revision, display name and naming source, primary ODD, associated ODDs, active ODD, session associations, timestamps, lifecycle, leases, pending moves and reconciliation references. Store session-to-workspace association history rather than assuming that one conversation always belongs to one physical directory.

### 4.2 Repository-wide history and routing

Use a repository-scoped Pi session directory through supported native configuration where available. Preserve session IDs and JSONL messages; import prior checkout/worktree histories non-destructively, with collision detection and rollback. Root conversations are visible across all workspaces, including archived workspaces; worker histories remain separately correlated. Keep the native `/resume` when supported. A resumed conversation must be routed to its correct workspace before any tool executes. If native resume cannot be intercepted safely, provide safe routing through `/workspace` and clearly document the native limitation; never silently resume in a wrong checkout.

Support four distinct operations: create a new workspace and conversation; start a new conversation in an existing workspace; resume an existing conversation in its associated workspace; move the current conversation to another existing workspace without merging or copying source changes. Before moving, preserve source work and its association history, validate target lease and runtime, and notify the model that previous file reads and paths may be stale. Do not implicitly carry pending changes or tasks into the target. Fresh conversations in an existing workspace recover work context through Gentle Shell's supported ODD mechanism, not by automatically injecting old conversation transcripts.

### 4.3 First ODD Binding and naming

Generate a unique provisional name such as `workspace-a82f`, directory `<parent>/.pi-worktrees/<project>-a82f`, and configurable provisional branch `workspace/a82f`. Manual creation supports optional descriptive name and explicit base branch/commit. Default base policy must be visible; prefer the configured repository base without silently fetching, rebasing or merging. First confirmed ODD creation or selection establishes the primary work identity exactly once per workspace. Derive a sanitized, collision-safe slug from the ODD identity. Manual names always take precedence. Retain a stable UUID suffix for directory uniqueness. Do not use an extra LLM call for naming.

Detect ODD ownership via verified Gentle Shell lifecycle/task metadata, with filesystem observation as corroboration. Mere reading, editing, listing or existence of an ODD is not sufficient to infer selection or ownership. Distinguish referenced, associated, active and primary ODDs. Existing documents inherited from the base are not automatically bound. Store canonical repository-relative ODD identity and relevant historical aliases. If the first confirmed ODD already belongs to another workspace, offer to switch to that workspace, preserving current work; only auto-route when explicit user policy and safe prerequisites permit. Do not silently migrate a dirty workspace or create duplicate ownership. A later ODD may be associated without renaming or moving the workspace; selecting one already associated elsewhere offers explicit routing. New unrelated work should use an explicit New workspace action. Do not infer semantic relatedness with an LLM. Automatic naming is one-time; subsequent renames are user-controlled.

#### One-Time Session Identity Fallback

Session identity is independent of workspace identity. On the first confirmed ODD work event in each root conversation (creation, explicit selection for execution, or an edit confirmed to belong to active ODD work), perform a one-time identity check. Mere reference reads, inherited documents and unrelated edits do not qualify. This applies equally to new conversations in existing workspaces. Do not reset this trigger when switching workspaces, changing ODDs, relocating, archiving or resuming a conversation.

If Gentle Shell or the user has already assigned a meaningful session identity at that point, preserve it and mark the check complete. Otherwise derive a readable session title from the active ODD and invoke Gentle Shell's existing prompt identity mechanism programmatically through a verified supported interface. Do not introduce a new tool, ask the model to invoke the existing tool, call an additional model, or modify upstream agent definitions. Preserve the immutable Pi session ID and existing work aliases; update the visible title through the native identity mechanism and refresh the TUI. The title need not be unique; the immutable session ID remains authoritative.

Persist the one-time check outcome keyed by session ID (pending, preserved, assigned or unavailable). Serialize with native/manual identity changes or use a supported conditional update; recheck before writing so an existing identity is never overwritten. Journal the initial event and intended title before mutation; recovery may finish the same interrupted operation idempotently but must not trigger a fresh naming decision for subsequent ODDs. If no supported identity interface or reliable identity detection exists, report the limitation and leave the session untouched. Do not silently substitute direct session-file edits. Naming must not interrupt an active turn; defer only the operation to a safe boundary when required. Manual and native session renaming remain available afterward.


#### Workspace directory layout and provenance

Use configurable roots with defaults relative to the canonical primary checkout: for `<parent>/<project>`, automatically provision unnamed root workspaces under `<parent>/.pi-worktrees/<project>-<short-id>` and place identified root workspaces under `<parent>/<project>-worktrees/<slug>-<short-id>`. Explicitly named manual workspaces may be created directly in the identified root; unnamed manual workspaces retain their manual provenance even in the provisional directory. Child Worker/Verify worktrees use a separate configurable hidden temporary root, preferably on the repository filesystem when needed for efficient provisioning; they are not persistent work items. Keep repository identity independent of the project basename; detect collisions across clones and use stable unique suffixes. Never overwrite an existing destination. Validate path permissions, Git move eligibility and filesystem boundaries. If physical relocation is unsupported, retain the current path and expose the pending move rather than using an unsafe copy/delete.

Persist creation provenance (`automatic`, `manual`, `external/adopted`, `delegated`) independently of names and paths. Discover external worktrees through Git rather than scanning only configured directories. A path being hidden or generic never implies that it is disposable.

### 4.4 Safe physical relocation

Update the display name immediately; defer physical directory and optional local branch renaming until Pi is fully idle, no tools/processes/workers or verifiers are active, no reconciliation is pending, and a relocation lease is held. Never cancel an active turn solely for naming. On shutdown or next safe startup, apply pending moves if prerequisites hold. Default identified root location is `<parent>/<project>-worktrees/<slug>-<short-id>`; branch naming remains separately configurable and must respect existing Git/stacked PR workflows. Never rename a published branch automatically.

Journal relocation intent and original path/ref; persist session state and recoverability; use supported `git worktree move` when eligible; update registry, current path mappings and affected integration metadata; reconstruct Pi using the supported session replacement/creation mechanism; validate tool cwd, project instructions, skills, extensions, Bash, Gentle Shell task context and optional indexes. Preserve the conversation ID and messages without replaying completed tools. Historical messages are immutable: maintain path aliases rather than rewriting prior tool outputs. If relocation APIs are unavailable, keep the physical path stable and expose the logical name; offer an explicit safe restart rather than claiming transparent relocation. A plain `process.chdir()` is insufficient. Notify the agent once of old/new paths, preserved state and stale absolute paths. Recover or roll back interrupted operations; fail closed if runtime binding is uncertain. Respect Git restrictions such as worktrees containing submodules and external processes that cannot be quiesced.

### 4.5 Leases, lifecycle and retirement

Use cross-process exclusive writer leases with owner/session/process identity, heartbeat or liveness verification, and fencing/generation checks. Do not reclaim a lease from elapsed time alone. Protect workspaces with active child agents, pending integration or relocation. Separate runtime activity from publication state: provisional/active/suspended/archived/missing are lifecycle states; dirty, conflicted, unpublished, published and merged are independent facts, not mutually exclusive states. Show these facts accurately without guessing PR status from a clean Git tree.

Keep root workspaces on session exit. Only automatically created, unbound or unused provisional root workspaces are candidates for automatic cleanup, including those left by interrupted startup or switching to existing work. Verify no meaningful conversation, local changes beyond known disposable provisioning artifacts, unique commits, active leases/processes or pending jobs would be lost. Manual creations and external/adopted worktrees are never eligible for this empty-workspace cleanup, even if they have no sessions. Empty conversation artifacts may be ignored for visibility, but never destroy meaningful history. Otherwise retain the workspace. Explicit removal archives workspace metadata and all conversation history; preserve branch by default. Block removal while leases, jobs or unresolved integrations exist. Dirty removal requires an explicit recoverable snapshot or explicit discard confirmation, including a clear summary of eligible ignored/local files and secrets that will not be backed up. Never delete unpublished commits or unknown worktrees silently. Branch deletion and session deletion are independent explicit operations, not part of removal. Archive restoration uses recorded branch/revision and retained recoverable state, never silently latest main. If recovery is impossible, retain history and offer explicit continuation in another workspace. Do not expose archived workspaces as live directories.

#### 4.5.1 Scoped provisional workspace cleanup

Expose a user-initiated Cleanup action from the workspace pane (`C` by default). Open a scope selector with Current project and All registered projects. The global scope enumerates the durable repository registry, not arbitrary filesystem paths or every Git checkout on disk. Resolve each registered repository against Git and validate its canonical identity before operating. Missing, inaccessible or ambiguous repositories must be skipped with an explanation; never infer ownership from a directory name, prefix or location.

Eligibility is restricted to automatically created provisional root workspaces that have never acquired a work identity or been explicitly adopted/retained. Physical location, provisional branch naming, session count and clean Git status alone do not establish eligibility. Exclude manual creations, external/adopted worktrees, identified workspaces and protected primary checkouts. Worker/Verify worktrees are covered by this action through their own rule (see "Subagent worktrees" below) rather than by the provisional-root eligibility check: they are never eligible as root workspaces, and they are removed only when the work in them is settled. Exclude the current bound workspace, active writer leases, active child agents, unresolved reconciliations, pending moves, unknown process state, and any workspace with uncommitted work, unique/unintegrated commits or non-regenerable local artifacts. Unknown safety conditions fail closed. Do not use elapsed time as proof that a workspace is abandoned.

A clean eligible workspace with meaningful conversations may be archived by this explicit bulk action; it must not be deleted by the automatic unused-workspace cleanup. Empty eligible workspaces may be retired with a minimal registry tombstone. No bulk operation may delete session files, branches, user work or recovery data. Before removing a directory, persist its registry entry, conversation associations, historical cwd aliases, base and recovery revision, and any necessary durable recovery reference. Preserve session names, ODD metadata, identity decisions and progress snapshots. Archived conversations remain discoverable through the project history and workspace manager; resume must use the existing missing-workspace recovery/session routing flow, restoring a safe workspace from recorded state or offering an explicit alternative, never silently opening the primary checkout or latest base. Do not introduce a second session recovery system.

Use a non-destructive preview showing scope, eligible workspaces, protected/skipped workspaces and reasons, repository grouping, session counts, and estimated reclaimable space only when reliably measurable (shared resources must not be double-counted). Require explicit confirmation.

#### Subagent worktrees

Cleanup acts on cascades and orphans, not only on provisional root workspaces. Removing a workspace
removes the subagent worktrees born from it, children and grandchildren; removing a session removes
the subagent worktrees tied to its delegations; and a subagent worktree whose parent workspace,
session or delegation no longer exists is an orphan and is removable. The cascade fails closed: a
child holding unintegrated, conflicting or failed changes is never removed, and neither is its
parent. A child is removable only when its delegation's integration is `merged`, `discarded` or
`not_applicable`, its agent is not queued or running, no writer lease is held on it and it is not the
workspace the current session is bound to; every other state is listed as protected with its reason
and is resolved only through `workspace_reconcile`'s `integrate` or `discard`. A child with no
delegation record at all is protected rather than guessed at, because its changes cannot be verified.
The preview and the confirmation break the removal down by role, state, cascade-versus-orphan, parent
and size, the children are removed before their parents through the normal child-removal path, which
verifies each child's tree against its retained changeset, and a child that changed after the preview
is refused instead of deleted. Revalidate candidates and acquire per-repository/workspace exclusion locks immediately before removal; if state changed since preview, skip the candidate. Invoke normal removal hooks and supported Git worktree removal without force; do not recursively delete arbitrary directories or run indiscriminate Git prune. Journal each operation independently; partial failures must preserve recovery metadata and permit retry without duplicate deletion. Do not hold locks while awaiting user confirmation. A cleanup summary reports removed/archived, skipped, failed and preserved sessions; session deletion count is always zero. Keep UI responsive, support cancellation between candidates, and refresh both panes after completion. Global cleanup must not stop or disrupt sessions in other projects.

### 4.6 `/workspace` TUI manager

Implement one user-facing popup following Gentle Shell visual conventions, using public Pi TUI APIs. Reuse upstream components only if supported public contracts exist. Two columns: left lists persistent workspaces; right lists root sessions for the focused workspace, with workspace details in its header. On opening, default to the Active status filter with external worktrees hidden. F cycles exactly Active → Provisional → Suspended → Active; there is no All status. Active means an identified, ongoing managed work item (including manually named workspaces), not necessarily a running process. Provisional means an automatically created root workspace without established identity; Suspended means a managed workspace explicitly paused by the user. Runtime activity, leases and publication facts remain independent of these categories. A manually created unnamed workspace remains protected by its provenance and is visible as Active unless explicitly suspended. Show the current workspace as a clearly marked pinned exception when excluded by the selected filter; do not reclassify it. Display an independent archived/missing recovery section or contextual view, not a fourth status in the cycle. A independently toggles unmanaged external Git worktrees, regardless of status filter, session count or filesystem path; display them in a separately labeled group and require explicit adoption before managed operations. Managed workspaces may be displayed even without sessions; the prior sessions-only filter is superseded. Keep the protected primary checkout non-selectable for agent writing. Temporary Worker/Verify worktrees remain excluded from every ordinary view; expose them in diagnostics. S explicitly suspends an eligible managed active workspace or reactivates a suspended one; suspension preserves files, sessions, branch and identity, must not interrupt active jobs, and must respect leases and pending integrations. D removes/archives the selected eligible managed workspace using the existing guarded removal and session preservation flow. Neither filtering nor toggling external visibility changes lifecycle or deletes anything. Display branch, status, dirty state, active lease, last activity, session count and pending relocation. Each session row shows name, last activity, ODD identity and task completion counts/progress; optionally show duration if reliable. Extract progress from actual Gentle Shell ODD data, using its supported parser/format; distinguish current shared ODD progress from historical end-of-session snapshots, and show unknown/unavailable rather than fabricated counts. Multiple ODDs must remain distinguishable. Preserve progress metadata when archived.

Keyboard focus changes action bar dynamically. Proposed keys (configurable to avoid Gentle Shell conflicts):

| Focus | Action | Key |
|---|---|---|
| Workspaces | New workspace (optional name/base) | N |
| Workspaces | Cycle Active / Provisional / Suspended status filter | F |
| Workspaces | Toggle external worktrees independently | A |
| Workspaces | Suspend / activate selected managed workspace | S |
| Workspaces | Move current conversation to selected workspace | Enter |
| Workspaces | Rename workspace | R |
| Workspaces | Remove/archive workspace | D |
| Workspaces | Cleanup eligible provisional root workspaces (project/global scope) | C |
| Archived workspace | Restore or inspect history | Enter / contextual action |
| Sessions | New conversation in selected workspace | N |
| Sessions | Resume selected conversation | Enter |
| Sessions | Rename conversation via supported Pi API | R |
| Both | Switch pane / navigate / close | Tab / arrows / Esc |

Support independent scroll, focus indication, keyboard-only operation, responsive width, theme colors, empty states, confirmations and recoverable errors. Do not mutate state on selection alone. Workspace creation and new-session actions must acquire target lease before switching; release old lease only after successful transition. Preserve old conversation when starting a new one. Surface ODD conflicts, relocation pending and integration failures. UI must remain responsive while scanning histories; avoid full JSONL rescans on each render. Include real terminal interaction tests and compare visual conventions against installed Gentle Shell version.

## 5. Delegation adapter contract

The adapter must discover supported plugin versions and capabilities; intercept existing launch operations, classify role, prepare workspace, inject the supported cwd/workspace field, correlate task IDs, observe terminal results, support cancellation and continuation, and publish integration state. No fork or modification of upstream prompt files. Preserve native tool schemas, permissions, concurrency limits, profiles, TUI and orchestration behavior.

Gentle Shell investigation targets: subagent_run, subagent_continue, workspace_root, writer surface registry, synchronous task results and background result messages. Their exact signatures and behavior must be validated against a pinned upstream revision and real runtime tests. Verify whether tool_call argument mutation is honored, including Code Mode and nested delegation, whether writerRoot is workspace-specific, and whether completion hooks run before messages reach the model. If any path cannot be intercepted safely, declare that capability unsupported; do not silently launch shared writers. Prefer a documented upstream extension contract over monkey-patching.

A batch launch must prepare an independent worktree for each writer/verifier, not one shared directory for an entire tool call. Explore retains the parent cwd and original read-only restrictions. Nested delegation inherits the immediate parent's state and remains subject to the same role policy. Root alone may create user-visible commits. A continuation of a removed worker recreates its workspace from a fresh parent snapshot only when prior changes are fully integrated; preserve session identity and notify it that old reads are stale. Pending/conflicted work resumes its retained workspace.

## 6. Snapshot and changeset semantics

Capture a stable parent tree including tracked modifications, deletions, staged and unstaged content, and eligible untracked files. Do not include ignored secrets by default; provision them separately. Define exclusions for generated outputs and internal metadata. Capture at a safe boundary with a temporary Git index or equivalent; do not change the parent's index, HEAD, branch, stash or working files. Internal Git objects and private retention refs are allowed, but must never appear in the user's branch history. Handle symlinks, executable bits, binary files, renames, submodules and LFS explicitly; unsupported cases fail clearly rather than silently losing content.

Workers use detached worktrees based on the snapshot. Changesets represent only the delta from that worker's initial snapshot, including new files and deletions. Persist full recoverable information before removal. No worker git add/commit/push is needed; capture may use an internal temporary index. Prevent accidental worker publication or commits through supported tool restrictions; document that worktrees alone cannot enforce arbitrary shell or process security.

## 7. Reconciliation

Perform a three-way reconciliation using worker base B, current parent P and worker result W. Integrate B→W into P without including inherited parent modifications a second time. Serialize integrations per parent. Stage candidate results in a scratch index/tree or scratch workspace; detect conflicts before publishing. Do not rely on git apply --3way directly against a dirty parent index. Preserve existing staging semantics, unrelated changes and file modes. Never overwrite unresolved conflicts or use destructive resets.

Apply only at a verified safe parent boundary with no in-flight writers; revalidate parent generation immediately before publication. For background jobs, a completed worker may remain integration_pending until safe. Maintain a journal and recoverable pre-apply state for interrupted multi-file updates. Filesystem-level atomicity across many files is not assumed. Conflicting changesets remain intact and the parent receives affected paths and recovery actions. One minimal reconciliation surface exists: the `workspace_reconcile` tool, with `inspect`, `integrate` and `discard`, available to the root parent only and mirrored by the `/workspace` panel's pending-integrations group. It is not a delegation tool. It never commits: staging and committing stay the parent's own Git work, because a small change may not deserve a commit yet. Verify agents never reconcile test outputs or source edits; unexpected source edits are reported and discarded or retained for diagnosis, never silently merged.

Textual merge success does not imply semantic correctness. Re-run affected tests through the existing verification workflow. Parent reviews integrated changes and uses normal Git staging and commits. Independent tasks may overlap files; dependent tasks still require sequencing.

## 8. Completion, notification and cleanup

Keep execution status separate from integration status. Suggested integration states: not_applicable, pending, integrating, merged, conflict, failed, discarded. Correlate all results using native task ID and attempt ID. Enrich native synchronous/background results when a supported pre-delivery hook exists; otherwise send a separate correlated integration notification without duplicating completion. Report changed files, conflict paths, snapshot/revision identity, cleanup outcome and verifier freshness. Never report merged before durable application. Coalesce notifications where practical and avoid waking the agent repeatedly for identical events.

A finished worker's changes are captured from its child worktree and retained there as `pending`; the completion block the parent reads names the changed files, the retained changeset and `workspace_reconcile` as the way to decide. Delete the worker worktree only after durable successful reconciliation or explicit discard, which are exactly the two decisions `workspace_reconcile` (or the panel's `I` and `X` keys) applies; retain on conflict, execution failure, pending integration or uncertain recovery. No need to wait for the root commit if recoverable changeset is retained. Verify worktrees may be removed after report persistence unless diagnostic retention applies. Explore has nothing to remove. Garbage collection must honor active leases, references, retention and recovery state; never force-remove a dirty unknown worktree. Retain changesets until an explicit retention policy or confirmed incorporation into a root commit, without guessing commit ownership.

## 9. Workspace provisioning

Provision root and isolated child workspaces before execution. Source precedence: immediate parent for task-specific state, explicitly configured primary checkout for reusable resources, then user-defined defaults. Use separate resource policies:

| Resource | Default strategy |
|---|---|
| Tracked source and eligible untracked source | Private snapshot |
| .env / local configuration | Explicit allowlisted private copy, preserve restrictive permissions |
| node_modules | Private or CoW by default; optional validated symlink reuse |
| Package download caches | Shared only where tool supports concurrent access |
| code index index | Optional consistent private clone plus incremental sync |
| Build/test outputs, temporary files, local DB | Private |
| Ports/services | Explicit allocation or hook-managed isolation |

Support a project/user allowlist (including a configurable ignored-file inclusion manifest), deny secret transfer to logs or changesets, and reject path traversal and symlink escape. Never copy all ignored files blindly. Exclude provisioning artifacts from reconciliation unless explicitly designated source changes.

Dependency reuse: allow an explicit primary-checkout node_modules source without letting agents install into it. Validate lockfile/manifests, platform, package manager, workspace layout and local dependency resolution. Shared dependencies must be immutable to participating agents; a plain symlink is not an enforcement boundary. If immutability or correct module resolution cannot be guaranteed, use a private install or CoW clone. Manifest/lockfile changes invalidate reuse and trigger private provisioning before dependency mutation. Avoid hardlinks for mutable files. Use reflinks only when supported; fallback to private copy/install. Do not automatically mutate primary checkout to install dependencies without explicit user policy.

Code-index adapter is optional: capture a consistent index from the immediate parent using supported backup/export or safe quiescent snapshot; never copy a live mutable database blindly or symlink a writable index. Validate relocation, schema and tool version; run incremental sync in the child; rebuild if unsupported. Refresh/invalidate parent index after reconciliation before relying on it. Explore uses the parent's existing read-only query path. No hard dependency on a particular indexing tool.

## 10. User hooks

Provide before_workspace_create, after_workspace_create, before_agent_start (provisioned), after_agent_finish, before_reconcile, after_reconcile, on_conflict, before_workspace_remove, after_workspace_remove, on_workspace_resume, before_workspace_move, after_workspace_move. Hook context includes role, repository, parent/workspace paths, IDs, snapshot and status; do not include secrets. Deterministic ordering, timeouts, cancellation, bounded output, idempotency and explicit failure policy are required. Required provisioning failures prevent execution. Cleanup failures retain registry state for retry. Repository scripts require explicit trust; no arbitrary hooks from newly checked-out untrusted branches. Hook commands run in the intended workspace; their outputs and mutations follow declared resource policy. Explore does not run workspace-creation hooks.

## 11. Contextual, additive system prompt

Preserve all upstream Gentle Shell rules, agent files and Pi base instructions. Inject only when the adapter and advertised capabilities are actually active. Prefer supported structured prompt composition (investigate `before_agent_start`, `systemPromptOptions.appendSystemPrompt` and provider integration) after Gentle Shell has supplied its instructions. Never edit upstream Markdown on disk. Use deterministic role-specific anchors: first an exact validated parallel-writers rule in Safety (historically “Parallel writers only with disjoint Allowed edit surfaces (runtime-enforced) or isolated worktrees.”), then a validated Safety or Delegation Rules heading, then an independent appended section. Treat anchors as versioned compatibility data, not universal guarantees; do not search/replace arbitrary similarly named content or lazy-loaded rules. If composition ordering is unreliable, use a supported append fallback. Verify final effective prompt and background-triggered turns; handle hooks that do not run on every turn. Ensure idempotence and preserve every original instruction. Keep blocks stable for prompt caching, with dynamic state delivered through normal messages. No extra model call for injection.

Proposed orchestrator block (insert after the validated anchor, or append as a standalone section):

> Managed workspace isolation is active. The orchestrator works in a persistent managed worktree. Use existing delegation tools and orchestration rules. Supported Worker and Verify agents automatically receive independent worktrees initialized from the parent's current state; Explore uses the parent's read-only workspace. Independent workers may run concurrently despite overlapping file paths because their writes are isolated; semantic dependencies still require sequencing. Respect each task's allowed edit surface and existing orchestration constraints. Do not manually manage child worktrees. Workers return changes, not commits. Only the root owns staging, commits and publication. Compatible changes reconcile automatically at safe boundaries. Completion is not integration: check integration status, resolve reported conflicts, and re-read affected files after integration. Verify the intended integrated state. Existing ODD, review, verification and delivery requirements remain unchanged.

Worker block: “You are running in an isolated workspace initialized from the parent's state at delegation. Do not commit or publish. The runtime reconciles your changes; other workers cannot see your unintegrated work. Follow existing task and edit-surface constraints.”

Verify block: “You are running in an isolated verification workspace initialized from the requested snapshot. Return verification evidence; workspace modifications are not reconciled or published. Report the tested state and any unexpected source changes.”

Explore needs no extra prompt if existing read-only rules and runtime enforcement suffice. Do not imply that Git worktrees provide process/security sandboxing. Do not weaken upstream restrictions or claim overlapping writers are permitted if the adapter cannot prove the runtime supports them. Test prompt ordering, anchor disappearance, duplicated insertion, provider integration, role-specific inheritance, session replacement and disabled mode. No dynamic IDs or paths in stable blocks; relocation is a separate correlated context event.

## 12. Configuration and observability

Proposed configuration: root isolation enabled; role policies worker=isolated_write, verify=isolated_verify, explore=parent_readonly; strict detectable-path enforcement; Gentle Shell adapter=auto/off (sole initial adapter); naming and base policies; deferred relocation; resource allowlists and strategies; hook definitions; retention and concurrency bounds. Provide a diagnostic command/status view showing adapter capabilities, workspace mapping, pending integrations, resource reuse and recovery actions. No new delegation tool. Record timings, bytes and statuses locally; never record secret contents. Provide dry-run diagnostics and opt-in debug logs.

## 13. Validation and benchmarks

Git worktrees isolate working trees and indexes while sharing repository metadata. No benchmark of this proposed implementation exists yet. Measure against shared-directory baseline, isolated worktrees without reconciliation, and this extension with/without reuse. Use identical tasks, pinned models/configurations, randomized task order, repeated runs, and report sample counts, median/p95 and uncertainty; keep deterministic fixtures separate from stochastic agent runs.

Fixture matrix: empty Pi startup/exit with no worktree; first-prompt routing and exactly-once delivery; manual empty workspace retention; interrupted provisional creation and safe cleanup; scoped bulk cleanup across multiple registered repositories (empty and historical-session provisionals, manual/external/identified exclusions, active and dirty protections, unique commits, local artifacts, stale preview, inaccessible repository, interrupted removal, retry and archived-session restoration); default Active filter; exact three-state F cycle without All; independent A toggle including sessionless external paths; sessionless managed visibility; pinned current workspace; suspend/reactivate without data loss; guarded D removal and archived recovery; hidden-to-identified relocation and path collisions; disjoint files; same file/disjoint functions; overlapping hunks; semantic cross-file conflict; dirty parent with staged/unstaged/untracked/deleted files; binary/mode changes; parent changes while worker runs; simultaneous completions; failed/cancelled workers; nested delegation; continuation; crash/restart during apply; stale verifier; read-only explorer; monorepo dependency changes; ignored secret handling; shared dependency mutation attempt; index clone/sync failure; missing worktree resume; multiple independent sessions; first ODD binding and subsequent ODDs; inherited ODD files not misclassified; existing ODD ownership; manual-name precedence; one-time session identity fallback (unnamed, native-named and manually named sessions, new conversation in existing workspace, multiple ODDs, resume, relocation, concurrent identity assignment and interrupted naming recovery); external worktree move/adoption; active lease collision and crash recovery; relocation with pending jobs; same conversation after cwd change; native resume routing; archived history and restoration; TUI focus/keybindings and accurate ODD progress; contextual prompt injection and fallback.

Metrics: lost edits, unintended parent/index mutations, clean integration rate, conflict detection precision, semantic test pass rate, time-to-integrated-and-verified outcome, worker wall time, preparation and reconciliation p50/p95, disk usage, dependency setup time, index sync time, scoped cleanup scan/removal latency and recovered bytes without double-counting shared resources, token overhead, notification latency and retained-workspace count. Count failed integrations as failures, not fast successes. Compare sequential baseline too. Sweep worker counts 1/2/4/8 and file-overlap intensity.

Acceptance gates: zero lost edits, zero silent conflicts, zero unintended user-visible commits, zero root checkout writes by supported workflows, zero verifier changes merged, zero explorer worktrees in supported read-only path, zero secret leakage in fixtures, exact recovery after injected failures, and complete project session discovery. Require zero unnecessary worktrees on empty startup where lazy routing is supported, no first prompt execution in the primary checkout, no automatic removal of manual or external empty workspaces, zero session deletions during scoped cleanup, zero removal of protected or unregistered workspaces, successful restoration of archived eligible provisional sessions, correct three-state filtering and independent external discovery, lossless suspension/reactivation, guarded individual removal, and no active turn cancellation for naming, no silent wrong-workspace resume, no session loss on archive or relocation, no automatic second ODD rename, no automatic session identity overwrite, at most one automatic identity decision per session, no additional model invocation for naming, no automatic deletion of unpublished work, and no duplicate active writers per persistent workspace. Verify all role prompts preserve upstream rules and accurately reflect runtime capabilities. All clean deterministic cases must preserve expected final contents and parent index. Performance targets are provisional: report overhead and speedup relative to baselines before setting release thresholds; no claim of universal parallel speedup. Test with real Gentle Shell installation and pinned Pi versions, not mocks alone.

## 14. Implementation milestones

1. Compatibility spike: pin Pi/Gentle Shell versions; inspect and test lazy first-prompt interception, exactly-once routing, startup, session switching, tool interception, background and Code Mode paths, writer registry and prompt composition. Publish supported capability matrix and blockers.
2. Core: registry, repository identity, root workspace protection, history/resume, immutable identity, leases, snapshots and crash recovery fixtures. Prove runtime relocation before enabling physical moves.
3. Adapter: role mapping, isolated worker/verify launches, live read-only exploration, task correlation and continuation.
4. Reconciliation: journaled three-way engine, safe-point scheduling, conflict recovery, notifications and lifecycle cleanup.
5. Provisioning: allowlists, private copies, optional dependency reuse, hooks, Code-index adapter and invalidation.
6. Workspace management: two-pane TUI, ODD binding/progress, workspace naming, one-time session identity fallback, explicit workspace creation, three-state filtering and independent external visibility, suspend/reactivate, guarded individual removal, session routing, archive/restore, scoped provisional cleanup with preview and confirmation, deferred physical relocation and contextual prompt injection.
7. Release validation: integration tests, benchmark harness, failure injection, documentation, migration and compatibility diagnostics.

Each milestone must include tests and documented invariants. Do not implement a new delegator as a shortcut. If an upstream hook is missing, document the limitation and propose a narrow upstream contract or supported launcher rather than hiding it.

## 15. Open technical decisions and validation dependencies

Before implementation, validate exact Pi startup, first-prompt interception and session APIs, Gentle Shell completion and writer-root behavior, safe-point scheduling, ODD selection and progress parsing, Gentle Shell prompt identity interface and reliable detection of existing session names, native resume routing, session replacement, cross-process cleanup exclusion and recovery of archived provisional sessions, prompt hook ordering, physical relocation, dependency immutability, and optional code-index portability. Pin the supported Pi and Gentle Shell revisions and document the supported platform matrix. Linux-first, TypeScript and SQLite remain proposed implementation choices. Gentle Shell is the sole initial delegation integration. No compatibility or benchmark result is claimed until the compatibility spike and real integration tests pass.

### Technical documentation

- Git worktrees: https://git-scm.com/docs/git-worktree
- Git apply: https://git-scm.com/docs/git-apply
- Git merge-tree: https://git-scm.com/docs/git-merge-tree
- Pi extension API: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md
- Gentle Shell: https://github.com/Gentleman-Programming/gentle-shell
- SQLite backup: https://www.sqlite.org/backup.html

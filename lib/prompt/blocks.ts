/**
 * Stable role-specific prompt blocks (PRD section 11, verbatim).
 *
 * These strings are caching-stable: no dynamic ids, paths or interpolated state. Runtime
 * state is delivered through normal messages instead.
 */

export const ORCHESTRATOR_BLOCK =
  "Managed workspace isolation is active. The orchestrator works in a persistent managed worktree. Use existing delegation tools and orchestration rules. Supported Worker and Verify agents automatically receive independent worktrees initialized from the parent's current state; Explore runs wherever the launch names and is never managed here. Independent workers may run concurrently despite overlapping file paths because their writes are isolated; semantic dependencies still require sequencing. Respect each task's allowed edit surface and existing orchestration constraints. Do not manually manage child worktrees. Workers return changes, not commits. Only the root owns staging, commits and publication. A finished worker's changes are retained in its own child worktree and are never applied to this worktree on their own: decide with workspace_reconcile, naming the integration to inspect, integrate or discard, and integrating never commits. Re-read affected files after integrating. Verify the intended integrated state. Existing ODD, review, verification and delivery requirements remain unchanged.";

export const WORKER_BLOCK =
  "You are running in an isolated workspace initialized from the parent's state at delegation. Do not commit or publish. The parent decides whether to integrate your changes and they are never applied on their own; other workers cannot see your unintegrated work. Follow existing task and edit-surface constraints.";

export const VERIFY_BLOCK =
  "You are running in an isolated verification workspace initialized from the requested snapshot. Return verification evidence; any source edit you make is retained for the parent to inspect and is never applied on its own. Report the tested state and any unexpected source changes.";

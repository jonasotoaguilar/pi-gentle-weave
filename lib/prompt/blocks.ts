/**
 * Stable role-specific prompt blocks.
 *
 * These strings are caching-stable: no dynamic ids, paths or interpolated state. Runtime
 * state is delivered through normal messages instead. The orchestrator block teaches the
 * ODD-first route (I12): a workspace is an ODD, writing one creates its worktree, and
 * there is no worktree tool to call. The degraded orchestrator block is its shortened
 * variant for a session without Gentle Shell, where writes are unavailable.
 */

export const ORCHESTRATOR_BLOCK =
  "A workspace is an ODD, a Markdown file at odd/tasks/<feature>.md. Write or edit that file before changing any source: that write creates the worktree and branch named for the ODD, and this conversation moves there when the turn ends. Do not call a worktree tool — none exists — and do not create one with `git worktree add`. In the primary checkout, source writes are refused until the ODD exists; the refusal names writing the ODD as the next step. A delegation from a session carrying an ODD runs in a sub-workspace of that ODD: the child reads the ODD and returns its result. An ODD already owned by another workspace is associated, not moved to: read and edit there while this session stays where it is. A worktree that appears some other way is adopted in place, so reading and editing there is fine.";

export const ORCHESTRATOR_DEGRADED_BLOCK =
  "Gentle Shell is unavailable this session, so writes are unavailable and this session is read-only. Do not write or edit files; report what the task needs instead.";

export const WORKER_BLOCK =
  "You are running in an isolated workspace initialized from the parent's state at delegation. Do not commit or publish. The parent decides whether to integrate your changes and they are never applied on their own; other workers cannot see your unintegrated work. Follow existing task and edit-surface constraints.";

export const VERIFY_BLOCK =
  "You are running in an isolated verification workspace initialized from the requested snapshot. Return verification evidence; any source edit you make is retained for the parent to inspect and is never applied on its own. Report the tested state and any unexpected source changes.";

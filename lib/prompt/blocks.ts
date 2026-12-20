/**
 * Stable role-specific prompt blocks.
 *
 * These strings are caching-stable: no dynamic ids, paths or interpolated state. Runtime
 * state is delivered through normal messages instead. The orchestrator block teaches the
 * ODD-first route (I12): a workspace is an ODD, writing one creates its worktree, and
 * there is no worktree tool to call. The degraded orchestrator block is its shortened
 * variant for a session without Gentle Shell. Verify and every non-worker agent are
 * untouched and receive no block.
 */

export const ORCHESTRATOR_BLOCK =
  "A workspace is an ODD, a Markdown file at odd/tasks/<feature>.md. Write or edit that file before changing any source: that write creates the worktree and branch named for the ODD, redirects the write there, and associates this session with it. Create worktrees by writing the ODD; there is no worktree tool, and `git worktree add` is not part of this route. In the primary checkout on its principal branch, writes are blocked: write an ODD for a worktree, or switch branches. Only one session may write or switch branches in the primary checkout; if another session owns it, write an ODD for a worktree. A delegation from a session carrying an ODD runs in a worker worktree of that ODD: the child reads the ODD and returns its result. An ODD already owned by another workspace is associated, not moved to: read and edit there while this session stays where it is. A worktree that appears some other way is adopted in place, so reading and editing there is fine.";

export const ORCHESTRATOR_DEGRADED_BLOCK =
  "Gentle Shell is unavailable this session, so ODD worktree routing, worktree registration and delegation interception are off and writes are unavailable through the ODD route.";

export const WORKER_BLOCK =
  "You are running in an isolated workspace initialized from the parent's state at delegation. Do not commit or publish. The parent decides whether to integrate your changes and they are never applied on their own; other workers cannot see your unintegrated work. Follow existing task and edit-surface constraints.";

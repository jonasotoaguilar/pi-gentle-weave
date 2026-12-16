// The two context questions every entry asks and none of them owns: the checkout a host
// context runs in, and whether this session is a delegated child.

/** The checkout a host context runs in, or this process's cwd when it names none. */
export function toolCwd(ctx: any): string {
  if (ctx && typeof ctx.cwd === "string" && ctx.cwd.length > 0) return ctx.cwd;
  return process.cwd();
}

// Worktree creation and the principal checkout's branch are the ORCHESTRATOR's actions: a subagent child is
// handed the worktree it works in and never creates one or leaves the default branch, so neither worktree
// guard judges a child (`GENTLE_PI_AGENTS_CHILD`, the signal the prompt blocks use).
export function oddChildSession(): boolean {
  return process.env.GENTLE_PI_AGENTS_CHILD === "1";
}

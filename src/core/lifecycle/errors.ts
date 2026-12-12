import type { WorkspaceId } from "../types.ts";

/** Base class of every lifecycle refusal that is not a plain programming error. */
export class LifecycleError extends Error {}

/** The requested workspace is not registered. */
export class WorkspaceNotFoundError extends LifecycleError {
  readonly workspaceId: WorkspaceId;

  constructor(workspaceId: WorkspaceId) {
    super(`workspace not found: ${workspaceId}`);
    this.name = "WorkspaceNotFoundError";
    this.workspaceId = workspaceId;
  }
}

/** A workspace is never created over an existing directory. */
export class DestinationExistsError extends LifecycleError {
  readonly path: string;

  constructor(path: string) {
    super(`destination already exists: ${path}`);
    this.name = "DestinationExistsError";
    this.path = path;
  }
}

/** An external worktree cannot be adopted without a validated identity. */
export class AdoptionRefusedError extends LifecycleError {
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string) {
    super(`cannot adopt worktree ${path}: ${reason}`);
    this.name = "AdoptionRefusedError";
    this.path = path;
    this.reason = reason;
  }
}

/** The configured child concurrency bound would be exceeded. */
export class ChildWorkspaceLimitError extends LifecycleError {
  readonly limit: number;
  readonly active: number;

  constructor(limit: number, active: number) {
    super(
      `child workspace refused: ${active} active child workspace(s) already reach the configured bound of ${limit}`,
    );
    this.name = "ChildWorkspaceLimitError";
    this.limit = limit;
    this.active = active;
  }
}

/** One reason a workspace operation is refused, with machine-readable code and human detail. */
export interface WorkspaceBlocker {
  code: string;
  detail: string;
}

/** A lifecycle operation was refused by a safety precondition (lease, children, dirty state...). */
export class WorkspaceBlockedError extends LifecycleError {
  readonly workspaceId: WorkspaceId;
  readonly blockers: WorkspaceBlocker[];

  constructor(workspaceId: WorkspaceId, blockers: WorkspaceBlocker[]) {
    super(
      `workspace ${workspaceId} is blocked: ${blockers.map((blocker) => blocker.code).join(", ")}`,
    );
    this.name = "WorkspaceBlockedError";
    this.workspaceId = workspaceId;
    this.blockers = blockers;
  }
}

/**
 * Session bootstrap (PRD 4.1 and 4.2).
 *
 * Resolves the repository from the process cwd, opens the registry, reconciles it with Git,
 * classifies the session's recorded cwd and binds the workspace writer lease. Nothing is created
 * for a session that starts in the primary checkout; every degraded path returns a notice.
 */

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { DelegationAdapter } from "./adapter/index.ts";
import type { PiContext, PiNotice } from "./api.ts";
import type { WorkspaceConfig } from "./config.ts";
import { discoverSessions, resolveSessionDirectory } from "./discovery.ts";
import { listWorktrees, resolveRepository } from "./git/index.ts";
import type { ReconcileResult } from "./lifecycle/index.ts";
import { reconcileOnStartup } from "./lifecycle/index.ts";
import type { Registry } from "./registry/index.ts";
import {
  acquireLease,
  defaultStateDir,
  LeaseHeldError,
  openRegistry,
  processStartMarker,
} from "./registry/index.ts";
import { checkRequirements, type RequirementsHost } from "./requirements.ts";
import { consumeRoutedSession } from "./routing.ts";
import {
  boundNotice,
  classifySessionCwd,
  leaseConflictNotice,
  missingNotice,
  primaryNotice,
  type RuntimeState,
  type SessionBinding,
  unavailableNotice,
  unmanagedNotice,
} from "./runtime.ts";
import type { WorkspaceRecord } from "./types.ts";

export interface BootstrapInput {
  ctx: PiContext;
  config: WorkspaceConfig;
  adapter: DelegationAdapter;
  /** Merged Pi settings, read only to locate the supported `sessionDir` surface. */
  settings?: unknown;
  /** Durable state directory; defaults to `PI_WORKSPACES_STATE_DIR` or the user state dir. */
  stateDir?: string;
  /**
   * Host probed for the Gentle Shell surfaces (I9). The extension passes its Pi host;
   * without one no probe runs and the verdict is available/not-degraded.
   */
  host?: RequirementsHost;
}

export interface BootstrapResult {
  state: RuntimeState;
  notices: PiNotice[];
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Baseline of worktree realpaths seen at session start (I6): adoption later treats only
 * worktrees absent from this set as new. A failed listing leaves an empty baseline rather
 * than failing the session; the scan then relies on the registry to skip managed workspaces.
 */
async function captureKnownWorktrees(cwd: string): Promise<Set<string>> {
  const known = new Set<string>();
  try {
    for (const entry of await listWorktrees(cwd)) {
      if (entry.prunable) continue;
      try {
        known.add(realpathSync(entry.path));
      } catch {
        // Prunable or vanished paths join the baseline only once Git reports them again.
      }
    }
  } catch {
    // No baseline this session; see the doc comment above.
  }
  return known;
}

export async function bootstrapSession(input: BootstrapInput): Promise<BootstrapResult> {
  const stateDir = input.stateDir ?? defaultStateDir();
  const sessionId = input.ctx.sessionManager.getSessionId();
  const notices: PiNotice[] = [];
  const registryPath = resolve(stateDir, "registry.db");
  const sessionDirectory = resolveSessionDirectory({
    sessionFile: input.ctx.sessionManager.getSessionFile(),
    settings: input.settings ?? {},
    cwd: input.ctx.cwd,
  });
  // A session this process just routed inherits its workspace from the route: the association and
  // the writer lease were recorded before the switch, so its start repeats neither.
  const routed = consumeRoutedSession(sessionId);
  // Gentle Shell requirement (I9): probed once here and recorded on both state paths below;
  // a disabled config short-circuits inside checkRequirements without touching the host.
  const requirements =
    input.host === undefined
      ? { available: true, missing: [] as string[], degraded: false }
      : checkRequirements({ host: input.host, config: input.config });

  let repository: RuntimeState["repository"] = null;
  let registry: Registry | null = null;
  let reconcile: ReconcileResult | null = null;
  let step: "resolve" | "open" = "resolve";

  try {
    const info = await resolveRepository(input.ctx.cwd);
    step = "open";
    registry = openRegistry(registryPath);
    const record = registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    repository = {
      id: record.id,
      commonDir: record.commonDir,
      topLevel: info.topLevel,
      primaryPath: record.primaryPath,
    };
    try {
      reconcile = await reconcileOnStartup({
        registry,
        config: input.config,
        repoPath: input.ctx.cwd,
        lockDir: stateDir,
      });
    } catch (error) {
      notices.push({
        kind: "warning",
        message: `pi-workspaces: startup reconciliation failed: ${errorMessage(error)}. The session continues without recovery results; run /workspace-status for the recorded state.`,
      });
    }
  } catch (error) {
    if (registry !== null) {
      registry.close();
      registry = null;
    }
    // A stable English reason keeps the notice readable whatever locale Git reports in.
    const reason =
      step === "resolve"
        ? `the working directory is not a Git repository (${errorMessage(error)})`
        : `the workspace registry is unavailable (${errorMessage(error)})`;
    const state: RuntimeState = {
      config: input.config,
      adapter: input.adapter,
      registry: null,
      repository: null,
      reconcile: null,
      stateDir,
      sessionId,
      sessionDirectory,
      discovery: {
        sessionDir: null,
        source: null,
        imported: 0,
        skipped: 0,
        unavailable: "the repository could not be resolved for this session",
      },
      requirements,
      binding: { kind: "unavailable", reason },
      leases: new Map<string, number>(),
      pendingMove: null,
      toolNotes: new Map<string, string>(),
      registeredRoots: new Set<string>(),
      notified: new Set<string>(),
      completed: new Set<string>(),
      knownWorktrees: new Set<string>(),
      bashTouched: false,
      toolTouched: false,
    };
    notices.push(unavailableNotice(reason));
    return { state, notices };
  }

  // Startup session discovery (PRD 4.2): import what Pi already recorded for this repository,
  // once per session start, and report a single coalesced notice only when something changed.
  // An absent or unreadable session directory never blocks the session; the /workspace panel (V) may.
  let discovery: RuntimeState["discovery"] = {
    sessionDir: null,
    source: null,
    imported: 0,
    skipped: 0,
    unavailable: "the repository could not be resolved for this session",
  };
  if (repository !== null) {
    const resolved = await discoverSessions({
      sessionDir: sessionDirectory,
      registry,
      repositoryId: repository.id,
      repoPath: repository.primaryPath,
      currentSessionId: sessionId,
    });
    discovery = resolved.state;
    if (resolved.notice !== null) notices.push(resolved.notice);
  }

  const sessionCwd = canonical(input.ctx.sessionManager.getCwd());
  const associatedId = registry.associations.currentWorkspaceForSession(sessionId);
  const workspaces = registry.workspaces.list(
    repository === null ? {} : { repositoryId: repository.id },
  );
  const associated =
    associatedId === null
      ? null
      : (workspaces.find((workspace) => workspace.id === associatedId) ?? null);

  const binding = classifySessionCwd({
    cwd: sessionCwd,
    primaryPath: canonical(repository?.primaryPath ?? input.ctx.cwd),
    workspaces,
    associatedWorkspaceId: associatedId,
    pathExists: existsSync,
  });

  // A session in the primary checkout is recorded too, so the panel lists it under its project
  // and marks it as the current conversation. It is never overwritten if already known.
  if (binding.kind === "primary" && registry !== null && repository !== null) {
    if (registry.sessions.get(sessionId) === null) {
      registry.sessions.upsert({
        id: sessionId,
        repositoryId: repository.id,
        file: input.ctx.sessionManager.getSessionFile(),
        name: input.ctx.sessionManager.getSessionName(),
        meaningful: false,
      });
    }
  }

  const state: RuntimeState = {
    config: input.config,
    adapter: input.adapter,
    registry,
    repository,
    reconcile,
    stateDir,
    sessionId,
    sessionDirectory,
    discovery,
    requirements,
    binding,
    leases: new Map<string, number>(),
    pendingMove: null,
    toolNotes: new Map<string, string>(),
    registeredRoots: new Set<string>(),
    notified: new Set<string>(),
    completed: new Set<string>(),
    knownWorktrees: new Set<string>(),
    bashTouched: false,
    toolTouched: false,
  };
  state.knownWorktrees = await captureKnownWorktrees(input.ctx.cwd);

  if (binding.kind === "managed") {
    try {
      const lease = acquireLease(
        binding.workspace.id,
        {
          sessionId,
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath: registryPath },
      );
      state.leases.set(lease.workspaceId, lease.generation);
      registry.sessions.upsert({
        id: sessionId,
        repositoryId: binding.workspace.repositoryId,
        file: input.ctx.sessionManager.getSessionFile(),
        name: input.ctx.sessionManager.getSessionName(),
        meaningful: false,
      });
      if (!routed) {
        registry.associations.append({
          sessionId,
          workspaceId: binding.workspace.id,
          cwd: sessionCwd,
        });
      }
      registry.workspaces.touch(binding.workspace.id);
      if (!routed) notices.push(boundNotice(binding.workspace, lease.generation));
    } catch (error) {
      if (error instanceof LeaseHeldError) {
        notices.push(leaseConflictNotice(binding.workspace, error.holder));
      } else {
        notices.push({
          kind: "error",
          message: `pi-workspaces: could not acquire the writer lease for ${binding.workspace.displayName} (${errorMessage(error)}); writes stay blocked until it is available.`,
        });
      }
    }
  } else {
    notices.push(noticeFor(binding, associated));
  }

  return { state, notices };
}

function noticeFor(
  binding: Exclude<SessionBinding, { kind: "managed" }>,
  associated: WorkspaceRecord | null,
): PiNotice {
  switch (binding.kind) {
    case "primary":
      return primaryNotice(associated);
    case "missing":
      return missingNotice(binding);
    case "unmanaged":
      return unmanagedNotice(binding.path, associated);
    case "unavailable":
      return unavailableNotice(binding.reason);
  }
}

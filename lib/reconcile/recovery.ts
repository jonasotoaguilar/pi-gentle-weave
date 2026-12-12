/**
 * Crash recovery for interrupted publications.
 *
 * The journal records one entry per publication, opened before the first parent byte changes.
 * An entry that is still `started` means the process died (or could not restore) mid-flight:
 * either every recorded entry landed and the journal update was lost, or the update is partial.
 * Recovery replays the first case and rolls back the second, idempotently.
 */

import type { WorkspaceConfig } from "../config.ts";
import { defaultStateDir, type Registry } from "../registry/index.ts";
import { withParentLock } from "./lock.ts";
import {
  auditPublication,
  type PublishJournalPayload,
  resolveWriter,
  rollbackPublication,
} from "./publish.ts";
import { PUBLISH_JOURNAL_OPERATION, RECONCILE_JOURNAL_SCOPE } from "./types.ts";

export type RecoveryOutcome = "completed" | "rolled_back" | "needs_review";

export interface RecoveredIntegration {
  journalId: number;
  integrationId: string | null;
  parentWorkspaceId: string;
  action: RecoveryOutcome;
  restored: string[];
  skipped: string[];
}

export interface RecoveryReport {
  recovered: RecoveredIntegration[];
}

export interface RecoverInterruptedOptions {
  registry: Registry;
  config: WorkspaceConfig;
  stateDir?: string;
  lockTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Validate a journal payload; a payload written by another version is not replayed blindly. */
export function parsePublishPayload(value: unknown): PublishJournalPayload | null {
  if (!isRecord(value)) return null;
  const { integrationId, parentWorkspaceId, repoPath, preApplyCommit, entries } = value;
  if (typeof parentWorkspaceId !== "string" || parentWorkspaceId.length === 0) return null;
  if (typeof repoPath !== "string" || repoPath.length === 0) return null;
  if (typeof preApplyCommit !== "string" || preApplyCommit.length === 0) return null;
  if (!Array.isArray(entries)) return null;
  if (typeof integrationId !== "string") return null;
  return value as unknown as PublishJournalPayload;
}

/** Replay or roll back every publication the journal records as unfinished. */
export async function recoverInterruptedIntegrations(
  options: RecoverInterruptedOptions,
): Promise<RecoveryReport> {
  const { registry } = options;
  const stateDir = options.stateDir ?? defaultStateDir();
  const recovered: RecoveredIntegration[] = [];

  for (const entry of registry.journal.listIncomplete(RECONCILE_JOURNAL_SCOPE)) {
    if (entry.operation !== PUBLISH_JOURNAL_OPERATION) continue;
    const payload = parsePublishPayload(entry.payload);
    if (payload === null) {
      registry.journal.fail(entry.id, { reason: "unreadable publication journal payload" });
      continue;
    }

    const recoveredEntry = await withParentLock(
      stateDir,
      payload.parentWorkspaceId,
      options.lockTimeoutMs,
      async (): Promise<RecoveredIntegration> => {
        try {
          const audits = await auditPublication(payload.repoPath, payload);
          if (audits.every((audit) => audit.applied)) {
            // Everything landed: keep the durable application and close the journal.
            registry.journal.complete(entry.id, { ...payload, recovered: "completed" });
            return {
              journalId: entry.id,
              integrationId: payload.integrationId,
              parentWorkspaceId: payload.parentWorkspaceId,
              action: "completed",
              restored: [],
              skipped: [],
            };
          }

          const rollback = await rollbackPublication({
            payload,
            writer: resolveWriter(undefined),
          });
          if (rollback.skipped.length > 0) {
            // The restore could not be completed: keep the entry started so a later recovery
            // finishes it instead of closing the journal over a modified parent.
            return {
              journalId: entry.id,
              integrationId: payload.integrationId,
              parentWorkspaceId: payload.parentWorkspaceId,
              action: "needs_review",
              restored: rollback.restored,
              skipped: rollback.skipped,
            };
          }
          registry.journal.rollBack(entry.id, {
            ...payload,
            recovered: "rolled_back",
            restored: rollback.restored,
            skipped: rollback.skipped,
          });
          return {
            journalId: entry.id,
            integrationId: payload.integrationId,
            parentWorkspaceId: payload.parentWorkspaceId,
            action: "rolled_back",
            restored: rollback.restored,
            skipped: rollback.skipped,
          };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          registry.journal.fail(entry.id, { ...payload, reason });
          return {
            journalId: entry.id,
            integrationId: payload.integrationId,
            parentWorkspaceId: payload.parentWorkspaceId,
            action: "needs_review",
            restored: [],
            skipped: payload.entries.map((item) => item.path),
          };
        }
      },
    );

    applyRecoveredStatus(registry, recoveredEntry);
    recovered.push(recoveredEntry);
  }

  return { recovered };
}

/** Record the recovered integration state so the caller stops seeing a stale `integrating`. */
function applyRecoveredStatus(registry: Registry, recovered: RecoveredIntegration): void {
  const integrationId = recovered.integrationId;
  if (integrationId === null || integrationId === "unbound") return;
  const integration = registry.integrations.get(integrationId);
  if (integration === null) return;
  const status = recovered.action === "completed" ? "merged" : "failed";
  registry.integrations.setStatus(integrationId, status);
  if (integration.delegationId !== null) {
    registry.delegations.setIntegrationStatus(integration.delegationId, status);
  }
}

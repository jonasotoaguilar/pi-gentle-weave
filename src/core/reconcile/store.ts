/**
 * Durable changeset store.
 *
 * A changeset is a directory under `<stateDir>/changesets/<id>/` holding the descriptor the
 * integration was attempted with and the last outcome. It is the recoverable record that
 * `inspect`, `retry` and `discard` work from, and it is removed only after durable success (when
 * retention is off) or an explicit discard.
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGit } from "../git/index.ts";
import { newId } from "../ids.ts";
import type { ChangesetDescriptor, IntegrationOutcome, VerifierFreshness } from "./types.ts";

export interface ChangesetRecord {
  id: string;
  integrationId: string;
  parentWorkspaceId: string;
  /** Parent workspace path the changeset is reconciled into. */
  repoPath: string;
  delegationId: string | null;
  descriptor: ChangesetDescriptor;
  verifier: VerifierFreshness;
  createdAt: number;
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function changesetsRoot(stateDir: string): string {
  return join(stateDir, "changesets");
}

export function changesetDirectory(stateDir: string, integrationId: string): string {
  return join(changesetsRoot(stateDir), safeName(integrationId));
}

/**
 * Delete one changeset's pin: the `refs/pi-workspaces/changesets/<id>` ref `captureChangeset`
 * writes so retention keeps the result trees reachable. An absent ref is already the desired state.
 *
 * The pin exists only while the changeset is recoverable: a durable merge already applied it and
 * an explicit discard dropped it, so neither keeps the result trees alive.
 */
export async function deleteChangesetRef(
  repoPath: string,
  integrationId: string,
): Promise<boolean> {
  const result = await runGit(
    repoPath,
    ["update-ref", "-d", `refs/pi-workspaces/changesets/${integrationId}`],
    { allowFailure: true },
  );
  return result.code === 0;
}

async function writeJson(target: string, value: unknown): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const tempPath = `${target}.${newId()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tempPath, target);
}

async function readJson(target: string): Promise<unknown | null> {
  try {
    const raw = await readFile(target, "utf8");
    return JSON.parse(raw) as unknown;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Persist the descriptor before the parent is touched. */
export async function saveChangesetRecord(
  stateDir: string,
  record: ChangesetRecord,
): Promise<string> {
  const directory = changesetDirectory(stateDir, record.integrationId);
  await writeJson(join(directory, "changeset.json"), record);
  return directory;
}

export async function loadChangesetRecord(
  stateDir: string,
  integrationId: string,
): Promise<ChangesetRecord | null> {
  const value = await readJson(join(changesetDirectory(stateDir, integrationId), "changeset.json"));
  if (!isRecord(value)) return null;
  if (typeof value.integrationId !== "string") return null;
  if (typeof value.parentWorkspaceId !== "string") return null;
  if (typeof value.repoPath !== "string") return null;
  const descriptor = value.descriptor;
  if (!isRecord(descriptor) || typeof descriptor.resultTreeHash !== "string") return null;
  return value as unknown as ChangesetRecord;
}

/** Record the last reconciliation outcome next to the descriptor. */
export async function saveIntegrationOutcome(
  stateDir: string,
  outcome: IntegrationOutcome,
): Promise<void> {
  await writeJson(
    join(changesetDirectory(stateDir, outcome.integrationId), "outcome.json"),
    outcome,
  );
}

export async function loadIntegrationOutcome(
  stateDir: string,
  integrationId: string,
): Promise<IntegrationOutcome | null> {
  const value = await readJson(join(changesetDirectory(stateDir, integrationId), "outcome.json"));
  return isRecord(value) ? (value as unknown as IntegrationOutcome) : null;
}

/** Remove the retained changeset; returns whether a directory existed. */
export async function removeChangesetRecord(
  stateDir: string,
  integrationId: string,
): Promise<boolean> {
  const directory = changesetDirectory(stateDir, integrationId);
  try {
    await stat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  await rm(directory, { recursive: true, force: true });
  return true;
}

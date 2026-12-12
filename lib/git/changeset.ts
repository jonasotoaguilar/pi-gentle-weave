import { buildWorktreeTree, commitTree, splitNul } from "./internal.ts";
import { runGit } from "./runner.ts";

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "typechange" | "mode";

export interface ChangeEntry {
  path: string;
  status: ChangeStatus;
  /** Previous path for renames. */
  oldPath?: string;
  /** Resulting file mode, omitted for deletions. */
  mode?: string;
}

export interface CaptureChangesetOptions {
  /** When given, pin the result commit on `refs/pi-workspaces/changesets/<id>`. */
  changesetId?: string;
  /** Repository-relative pathspecs/globs excluded from the captured tree. */
  exclude?: string[];
}

export interface ChangesetResult {
  baseTreeHash: string;
  resultTreeHash: string;
  resultCommitHash: string;
  changes: ChangeEntry[];
}

interface RawChange {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  statusCode: string;
}

function classify(raw: RawChange): ChangeStatus {
  if (raw.statusCode.startsWith("R")) return "renamed";
  if (raw.statusCode.startsWith("A") || raw.oldMode === "000000") return "added";
  if (raw.statusCode.startsWith("D") || raw.newMode === "000000") return "deleted";
  if (raw.statusCode.startsWith("T")) return "typechange";
  if (raw.oldMode !== raw.newMode && raw.oldSha === raw.newSha) return "mode";
  return "modified";
}

/** Compute the tree delta between two trees, preserving renames and modes. */
async function diffTrees(
  repoPath: string,
  baseTreeHash: string,
  resultTreeHash: string,
): Promise<ChangeEntry[]> {
  const { stdout } = await runGit(repoPath, [
    "diff-tree",
    "-r",
    "-z",
    "-M",
    "--no-commit-id",
    "--raw",
    baseTreeHash,
    resultTreeHash,
  ]);
  const tokens = splitNul(stdout);
  const changes: ChangeEntry[] = [];

  let index = 0;
  while (index < tokens.length) {
    const header = tokens[index];
    if (header === undefined) break;
    if (!header.startsWith(":")) {
      index += 1;
      continue;
    }
    const fields = header.slice(1).split(" ");
    const oldMode = fields[0];
    const newMode = fields[1];
    const oldSha = fields[2];
    const newSha = fields[3];
    const statusCode = fields[4];
    if (!oldMode || !newMode || !oldSha || !newSha || !statusCode) {
      index += 1;
      continue;
    }
    const raw: RawChange = { oldMode, newMode, oldSha, newSha, statusCode };
    const status = classify(raw);

    if (status === "renamed") {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      index += 3;
      if (oldPath === undefined || newPath === undefined) continue;
      const entry: ChangeEntry = { path: newPath, status, oldPath };
      if (newMode !== "000000") entry.mode = newMode;
      changes.push(entry);
      continue;
    }

    const path = tokens[index + 1];
    index += 2;
    if (path === undefined) continue;
    const entry: ChangeEntry = { path, status };
    if (status !== "deleted" && newMode !== "000000") entry.mode = newMode;
    changes.push(entry);
  }

  return changes;
}

/**
 * Capture the delta from a worker's initial snapshot (base tree) to its current
 * working-tree content, including new files and deletions. Uses a temporary
 * index and never modifies the workspace.
 */
export async function captureChangeset(
  workspacePath: string,
  baseTreeHash: string,
  options: CaptureChangesetOptions = {},
): Promise<ChangesetResult> {
  const { treeHash, headRevision } = await buildWorktreeTree(workspacePath, options.exclude ?? []);
  const changes = await diffTrees(workspacePath, baseTreeHash, treeHash);
  const resultCommitHash = await commitTree(
    workspacePath,
    treeHash,
    headRevision,
    `pi-workspaces changeset ${options.changesetId ?? treeHash}`,
  );
  if (options.changesetId !== undefined) {
    await runGit(workspacePath, [
      "update-ref",
      `refs/pi-workspaces/changesets/${options.changesetId}`,
      resultCommitHash,
    ]);
  }
  return { baseTreeHash, resultTreeHash: treeHash, resultCommitHash, changes };
}

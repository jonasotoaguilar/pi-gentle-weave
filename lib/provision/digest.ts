/**
 * Content identity of what provisioning wrote, recorded in the manifest at provision time
 * and recomputed from the worktree alone at verification time — never against the live
 * source, which may have moved on (or been edited to match) since provisioning.
 *
 * - `copy`: sha256 of the copied file bytes.
 * - `symlink`: a tree digest of the real directory provisioning builds — a sorted list of
 *   (relative path, kind `symlink`|`dir`, readlink target verbatim, or file sha256 for
 *   anything copied, such as the platform marker). Symlinked directories are never
 *   descended into: their verbatim target is the identity.
 * - `clone`/`private`: a tree digest of the materialized directory — a sorted list of
 *   (relative path, kind file|symlink|dir, mode, size, sha256 of bytes or readlink target
 *   verbatim). Regular files keep the digest computed while they were copied
 *   (`knownFileDigests`), so verification at provision time stays near the copy itself;
 *   only files provisioning did not copy through that path (the platform marker) are read.
 *
 * The digest is the sha256 of the canonical lines joined with `\n`. Any failure to read
 * the tree (missing root, a root that is not a real directory, unreadable entries) yields
 * null, which never equals a recorded digest: verification fails closed.
 */

import { createHash, type Hash } from "node:crypto";
import type { Dirent } from "node:fs";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { NodeModulesStrategy } from "./types.ts";

function hashingTransform(hash: Hash): Transform {
  return new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      hash.update(chunk as Buffer);
      callback(null, chunk);
    },
  });
}

/** Stream one file through sha256 without holding its bytes in memory. */
export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await pipeline(createReadStream(path), hashingTransform(hash), sink);
  return hash.digest("hex");
}

/**
 * Copy one regular file while hashing the bytes that pass through, so the recorded digest
 * costs near the copy itself instead of a second read. The destination must not exist.
 */
export async function copyFileWithDigest(source: string, destination: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(
    createReadStream(source),
    hashingTransform(hash),
    createWriteStream(destination, { flags: "wx" }),
  );
  return hash.digest("hex");
}

function hashLines(lines: readonly string[]): string {
  const hash: Hash = createHash("sha256");
  hash.update(lines.join("\n"));
  return hash.digest("hex");
}

function modeOf(mode: number): string {
  return String(mode & 0o777);
}

async function treeLines(
  root: string,
  strategy: NodeModulesStrategy,
  knownFileDigests?: ReadonlyMap<string, string>,
): Promise<string[] | null> {
  const rootInfo = await lstat(root).catch(() => null);
  if (rootInfo === null || !rootInfo.isDirectory()) return null;
  const lines: string[] = [];
  const walk = async (relativeDir: string): Promise<boolean> => {
    let children: Dirent[];
    try {
      children = await readdir(relativeDir === "" ? root : join(root, relativeDir), {
        withFileTypes: true,
      });
    } catch {
      return false;
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      const relativePath = relativeDir === "" ? child.name : `${relativeDir}/${child.name}`;
      const absolute = join(root, relativePath);
      const info = await lstat(absolute).catch(() => null);
      if (info === null) return false;
      if (strategy === "symlink") {
        if (info.isSymbolicLink()) {
          const target = await readlink(absolute).catch(() => null);
          if (target === null) return false;
          lines.push(`symlink\t${relativePath}\t${target}`);
          continue;
        }
        if (info.isDirectory()) {
          lines.push(`dir\t${relativePath}`);
          if (!(await walk(relativePath))) return false;
          continue;
        }
        if (info.isFile()) {
          const digest =
            knownFileDigests?.get(relativePath) ?? (await sha256OfFile(absolute).catch(() => null));
          if (digest === null) return false;
          lines.push(`file\t${relativePath}\t${digest}`);
          continue;
        }
        lines.push(`other\t${relativePath}`);
        continue;
      }
      // clone/private
      if (info.isSymbolicLink()) {
        const target = await readlink(absolute).catch(() => null);
        if (target === null) return false;
        lines.push(`symlink\t${relativePath}\t${modeOf(info.mode)}\t${info.size}\t${target}`);
        continue;
      }
      if (info.isDirectory()) {
        lines.push(`dir\t${relativePath}\t${modeOf(info.mode)}\t0`);
        if (!(await walk(relativePath))) return false;
        continue;
      }
      if (info.isFile()) {
        const digest =
          knownFileDigests?.get(relativePath) ?? (await sha256OfFile(absolute).catch(() => null));
        if (digest === null) return false;
        lines.push(`file\t${relativePath}\t${modeOf(info.mode)}\t${info.size}\t${digest}`);
        continue;
      }
      lines.push(`other\t${relativePath}\t${modeOf(info.mode)}\t${info.size}`);
    }
    return true;
  };
  return (await walk("")) ? lines : null;
}

/**
 * The tree digest of the materialized directory at `root` under `strategy`, or null when
 * the tree cannot be read exactly as provisioning built it. `knownFileDigests` carries the
 * per-file digests computed while copying (POSIX paths relative to `root`).
 */
export async function computeTreeDigest(
  root: string,
  strategy: NodeModulesStrategy,
  knownFileDigests?: ReadonlyMap<string, string>,
): Promise<string | null> {
  const lines = await treeLines(root, strategy, knownFileDigests);
  return lines === null ? null : hashLines(lines);
}

/** The recorded identity of one `copy` entry: sha256 of the copied file bytes. */
export async function computeCopyDigest(absolutePath: string): Promise<string | null> {
  const info = await lstat(absolutePath).catch(() => null);
  return info?.isFile() ? sha256OfFile(absolutePath).catch(() => null) : null;
}

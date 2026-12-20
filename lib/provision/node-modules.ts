import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { computeTreeDigest, copyFileWithDigest, sha256OfFile } from "./digest.ts";
import type {
  NodeModulesStrategy,
  ProvisionManifestEntry,
  ProvisionMarkerRecord,
} from "./types.ts";

/** Marker written inside a provably installed dependency tree; reused to validate platform/ABI. */
export const PLATFORM_MARKER_FILE = ".pi-workspaces-platform.json";

const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

const MANIFEST_FILES = ["package.json", "pnpm-workspace.yaml"] as const;
const GLOB_CHARS = /[*?[\]{}]/;

/** Platform/ABI signature a dependency tree was installed for. */
export function platformSignature(): string {
  return `${process.platform}-${process.arch}-${process.versions.modules}`;
}

export interface ReuseValidation {
  ok: boolean;
  /** Human-readable validation failures. They name paths and lockfiles, never file contents. */
  reasons: string[];
}

function isFsError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return null;
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return false;
    throw error;
  }
}

async function isReadableDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return false;
    await access(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function detectPackageManager(lockfiles: ReadonlySet<string>): string | null {
  if (lockfiles.has("pnpm-lock.yaml")) return "pnpm";
  if (lockfiles.has("yarn.lock")) return "yarn";
  if (lockfiles.has("bun.lock") || lockfiles.has("bun.lockb")) return "bun";
  if (lockfiles.has("package-lock.json") || lockfiles.has("npm-shrinkwrap.json")) return "npm";
  return null;
}

interface ParsedManifest {
  packageManager: string | null;
  dependencies: string[];
  workspaceDirs: string[];
}

function parseManifest(raw: string | null): ParsedManifest | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as {
      packageManager?: unknown;
      dependencies?: unknown;
      workspaces?: unknown;
    };
    const dependencies =
      typeof parsed.dependencies === "object" && parsed.dependencies !== null
        ? Object.keys(parsed.dependencies)
        : [];
    const declaration = parsed.workspaces;
    const patterns = Array.isArray(declaration)
      ? declaration.filter((value): value is string => typeof value === "string")
      : typeof declaration === "object" &&
          declaration !== null &&
          Array.isArray((declaration as { packages?: unknown }).packages)
        ? (declaration as { packages: unknown[] }).packages.filter(
            (value): value is string => typeof value === "string",
          )
        : [];
    const workspaceDirs = patterns.filter((pattern) => !GLOB_CHARS.test(pattern));
    return {
      packageManager: typeof parsed.packageManager === "string" ? parsed.packageManager : null,
      dependencies,
      workspaceDirs,
    };
  } catch {
    return null;
  }
}

function localDependencySpec(spec: unknown): boolean {
  if (typeof spec !== "string") return false;
  return spec.startsWith("workspace:") || spec.startsWith("file:") || spec.startsWith("link:");
}

function toNativeRelative(relativeDir: string): string {
  return sep === "/" ? relativeDir : relativeDir.split("/").join(sep);
}

function parentRelative(relativeDir: string): string {
  const slash = relativeDir.lastIndexOf("/");
  return slash < 0 ? "" : relativeDir.slice(0, slash);
}

function basenameRelative(relativeDir: string): string {
  const slash = relativeDir.lastIndexOf("/");
  return slash < 0 ? relativeDir : relativeDir.slice(slash + 1);
}

function joinRelative(root: string, relativeDir: string): string {
  return relativeDir === "" ? root : join(root, toNativeRelative(relativeDir));
}

async function hasAnyLockfile(directory: string): Promise<boolean> {
  for (const name of LOCKFILES) {
    if ((await readTextOrNull(join(directory, name))) !== null) return true;
  }
  return false;
}

/** Validate manifests, lockfiles, package manager and declared dependencies for `node_modules`. */
async function validateNodeModulesManifests(
  sourceRoot: string,
  workspaceRoot: string,
  sourceModules: string,
  relativeDir: string,
  reasons: string[],
): Promise<void> {
  const packageRel = parentRelative(relativeDir);
  const sourcePackageRoot = joinRelative(sourceRoot, packageRel);
  const targetPackageRoot = joinRelative(workspaceRoot, packageRel);

  // A nested package in a monorepo usually shares the repository root lockfile; use the package
  // directory's own lockfile when it has one, otherwise the repository root lockfile context.
  let sourceLockRoot = sourcePackageRoot;
  let targetLockRoot = targetPackageRoot;
  if (
    packageRel !== "" &&
    !(await hasAnyLockfile(sourcePackageRoot)) &&
    !(await hasAnyLockfile(targetPackageRoot))
  ) {
    sourceLockRoot = sourceRoot;
    targetLockRoot = workspaceRoot;
  }

  const sourceLockfiles = new Set<string>();
  const targetLockfiles = new Set<string>();
  let matchingLockfile = false;
  for (const name of LOCKFILES) {
    const sourceText = await readTextOrNull(join(sourceLockRoot, name));
    const targetText = await readTextOrNull(join(targetLockRoot, name));
    if (sourceText !== null) sourceLockfiles.add(name);
    if (targetText !== null) targetLockfiles.add(name);
    if (sourceText === null && targetText === null) continue;
    if (sourceText === null || targetText === null || sourceText !== targetText) {
      reasons.push(`lockfile mismatch: ${name}`);
      continue;
    }
    matchingLockfile = true;
  }
  if (!matchingLockfile && reasons.length === 0) reasons.push("no matching lockfile");

  const sourcePackageRaw = await readTextOrNull(join(sourcePackageRoot, "package.json"));
  const targetPackageRaw = await readTextOrNull(join(targetPackageRoot, "package.json"));
  if (sourcePackageRaw !== targetPackageRaw) reasons.push("manifest mismatch: package.json");
  for (const name of MANIFEST_FILES) {
    if (name === "package.json") continue;
    const sourceText = await readTextOrNull(join(sourcePackageRoot, name));
    const targetText = await readTextOrNull(join(targetPackageRoot, name));
    if (sourceText !== targetText) reasons.push(`manifest mismatch: ${name}`);
  }

  const sourceManager = detectPackageManager(sourceLockfiles);
  const targetManager = detectPackageManager(targetLockfiles);
  if (sourceManager === null) reasons.push("package manager not detected");
  else if (targetManager !== sourceManager) {
    reasons.push(`package manager mismatch: ${targetManager ?? "unknown"}`);
  }

  const sourceManifest = parseManifest(sourcePackageRaw);
  const targetManifest = parseManifest(targetPackageRaw);
  if (sourcePackageRaw !== null && sourceManifest === null) {
    reasons.push("manifest is not valid JSON: package.json");
  }
  const declaredManager = sourceManifest?.packageManager ?? null;
  if (declaredManager !== null && sourceManager !== null) {
    const declaredName = declaredManager.split("@")[0] ?? "";
    if (declaredName !== sourceManager) {
      reasons.push("declared package manager does not match the lockfile");
    }
  }

  for (const name of targetManifest?.workspaceDirs ?? []) {
    const sourceWorkspace = await isReadableDirectory(join(sourceRoot, name));
    const targetWorkspace = await isReadableDirectory(join(workspaceRoot, name));
    if (!sourceWorkspace || !targetWorkspace) reasons.push(`workspace layout missing: ${name}`);
  }

  const targetDependencySpecs = await readDependencySpecs(join(targetPackageRoot, "package.json"));
  for (const [name, spec] of targetDependencySpecs) {
    if (localDependencySpec(spec)) continue;
    if (!(await pathExists(join(sourceModules, name)))) {
      reasons.push(`dependency not resolved in source node_modules: ${name}`);
    }
  }
}

/**
 * Decide whether one source dependency directory may be reused by `workspaceRoot` through a
 * symlink. A `node_modules` directory additionally validates lockfiles, manifests, package manager
 * and local dependencies; every directory validates the platform/ABI marker when present. A plain
 * symlink is only an optimization, never an immutability boundary.
 */
export async function validateDependencyReuse(
  sourceRoot: string,
  workspaceRoot: string,
  relativeDir: string,
  platform: string = platformSignature(),
): Promise<ReuseValidation> {
  const sourceDependency = joinRelative(sourceRoot, relativeDir);
  if (!(await isReadableDirectory(sourceDependency))) {
    return {
      ok: false,
      reasons: [`source ${relativeDir} is missing or unreadable`],
    };
  }
  const reasons: string[] = [];

  if (basenameRelative(relativeDir) === "node_modules") {
    await validateNodeModulesManifests(
      sourceRoot,
      workspaceRoot,
      sourceDependency,
      relativeDir,
      reasons,
    );
  }

  // A source tree may come straight from the primary checkout and carry no marker at all (we
  // never write into a source); when a marker exists its platform and source identity must hold.
  const markerRaw = await readTextOrNull(join(sourceDependency, PLATFORM_MARKER_FILE));
  if (markerRaw !== null) {
    try {
      const marker = JSON.parse(markerRaw) as { signature?: unknown; source?: unknown };
      if (typeof marker.signature !== "string") {
        reasons.push("platform marker is invalid");
      } else if (marker.signature !== platform) {
        reasons.push("platform mismatch");
      }
      if ("source" in marker) {
        if (typeof marker.source !== "string" || marker.source.trim() === "") {
          reasons.push("platform marker is invalid");
        } else if (!(await isReadableDirectory(marker.source))) {
          reasons.push("platform marker source identity mismatch");
        }
      }
    } catch {
      reasons.push("platform marker is invalid");
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/** Validate root `node_modules` reuse, preserving the dedicated public entry point. */
export async function validateNodeModulesReuse(
  sourceRoot: string,
  workspaceRoot: string,
  platform: string = platformSignature(),
): Promise<ReuseValidation> {
  return validateDependencyReuse(sourceRoot, workspaceRoot, "node_modules", platform);
}

async function readDependencySpecs(packageJsonPath: string): Promise<Array<[string, unknown]>> {
  const raw = await readTextOrNull(packageJsonPath);
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as { dependencies?: unknown };
    if (typeof parsed.dependencies !== "object" || parsed.dependencies === null) return [];
    return Object.entries(parsed.dependencies);
  } catch {
    return [];
  }
}

interface TreeEntry {
  relativePath: string;
  kind: "file" | "symlink";
  mode: number;
  size: number;
}

interface CopyTreeResult {
  strategy: "private" | "clone";
  bytes: number;
  materialized: boolean;
  /** Per-file sha256 computed while each file was copied (POSIX paths from the tree root). */
  fileDigests: Map<string, string>;
}

async function collectTree(root: string, prefix = ""): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [];
  const children = (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const child of children) {
    if (prefix === "" && child.name === PLATFORM_MARKER_FILE) continue;
    const relativePath = join(prefix, child.name);
    const info = await lstat(join(root, relativePath));
    if (info.isSymbolicLink()) {
      entries.push({ relativePath, kind: "symlink", mode: info.mode & 0o777, size: 0 });
      continue;
    }
    if (info.isDirectory()) {
      entries.push(...(await collectTree(root, relativePath)));
      continue;
    }
    if (info.isFile()) {
      entries.push({
        relativePath,
        kind: "file",
        mode: info.mode & 0o777,
        size: info.size,
      });
    }
  }
  return entries;
}

function cloneUnsupported(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "EXDEV" ||
    code === "EINVAL" ||
    code === "ENOSYS"
  );
}

/**
 * Copy a dependency tree. `clone` probes reflink support first and falls back to a private copy;
 * a private copy never hardlinks mutable files.
 */
async function copyTree(
  sourceModules: string,
  destinationModules: string,
  requested: "private" | "clone",
): Promise<CopyTreeResult> {
  const entries = await collectTree(sourceModules);
  const fileDigests = new Map<string, string>();
  if (entries.length === 0) {
    return { strategy: requested, bytes: 0, materialized: false, fileDigests };
  }
  await mkdir(destinationModules, { recursive: true });
  const files = entries.filter((entry) => entry.kind === "file");
  let strategy: "private" | "clone" = "private";

  const copyRegularFile = async (relativePath: string, flags: number): Promise<string> => {
    const destination = join(destinationModules, relativePath);
    const source = join(sourceModules, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    let digest: string;
    if (flags === constants.COPYFILE_EXCL) {
      // Private copy: hash the bytes while they are copied.
      digest = await copyFileWithDigest(source, destination);
    } else {
      await copyFile(source, destination, flags);
      digest = await sha256OfFile(destination);
    }
    const info = await lstat(source);
    await chmod(destination, info.mode & 0o777);
    return digest;
  };

  if (requested === "clone" && files.length > 0) {
    const probe = files[0];
    if (probe !== undefined) {
      try {
        fileDigests.set(
          probe.relativePath,
          await copyRegularFile(probe.relativePath, constants.COPYFILE_FICLONE_FORCE),
        );
        strategy = "clone";
      } catch (error) {
        if (!cloneUnsupported(error)) throw error;
      }
    }
  }

  for (const entry of entries) {
    if (await pathExists(join(destinationModules, entry.relativePath))) continue;
    if (entry.kind === "symlink") {
      const destination = join(destinationModules, entry.relativePath);
      await mkdir(dirname(destination), { recursive: true });
      await symlink(await readlink(join(sourceModules, entry.relativePath)), destination);
      continue;
    }
    const flags = strategy === "clone" ? constants.COPYFILE_FICLONE : constants.COPYFILE_EXCL;
    fileDigests.set(entry.relativePath, await copyRegularFile(entry.relativePath, flags));
  }

  const bytes = files.reduce((total, entry) => total + entry.size, 0);
  return { strategy, bytes, materialized: true, fileDigests };
}

export function symlinkType(info: Awaited<ReturnType<typeof lstat>>): "file" | "dir" | "junction" {
  if (!info.isDirectory()) return "file";
  return process.platform === "win32" ? "junction" : "dir";
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

interface LinkContext {
  sourceModules: string;
  sourceModulesReal: string;
  destinationModules: string;
  workspaceRoot: string;
  mirroredEntries: ReadonlySet<string>;
}

async function targetExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR") || isFsError(error, "ELOOP")) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether a path in the new workspace will be readable after entry linking: either it exists
 * already, or it lives under a mirrored source entry that will be linked into the new
 * `node_modules` directory.
 */
async function willExistInNewTree(candidate: string, context: LinkContext): Promise<boolean> {
  if (isInside(context.destinationModules, candidate)) {
    const rel = relative(context.destinationModules, candidate);
    if (rel === "") return true;
    const top = rel.split(sep)[0] ?? "";
    if (!context.mirroredEntries.has(top)) return false;
    return await targetExists(join(context.sourceModules, rel));
  }
  if (isInside(context.workspaceRoot, candidate)) {
    return await targetExists(candidate);
  }
  return false;
}

/**
 * Map a source target inside the reused dependency tree onto the corresponding path in the new
 * workspace's real `node_modules` directory, or null when that path is not mirrored there.
 */
async function mappedNodeModulesTarget(
  resolved: string,
  context: LinkContext,
): Promise<string | null> {
  if (!isInside(context.sourceModulesReal, resolved)) return null;
  const rel = relative(context.sourceModulesReal, resolved);
  if (rel === "") return context.destinationModules;
  const top = rel.split(sep)[0] ?? "";
  if (!context.mirroredEntries.has(top)) return null;
  const mapped = join(context.destinationModules, rel);
  if (!(await willExistInNewTree(mapped, context))) return null;
  return mapped;
}

/**
 * Link one source entry. A relative source symlink keeps its raw target only when that target is
 * reachable inside the new workspace (already present or mirrored through linked entries); any
 * other symlink is linked to a reachable mapped path in the new dependency tree, or to its
 * resolved existing source target as a fallback, so it stays readable from the new workspace.
 * Dangling targets are skipped.
 */
async function linkSourceEntry(
  sourcePath: string,
  destinationPath: string,
  info: Awaited<ReturnType<typeof lstat>>,
  context: LinkContext,
): Promise<void> {
  if (info.isSymbolicLink()) {
    const raw = await readlink(sourcePath);
    const resolved = await realpath(sourcePath).catch(() => null);
    if (resolved === null) return;
    if (!isAbsolute(raw)) {
      const candidate = resolve(dirname(destinationPath), raw);
      if (await willExistInNewTree(candidate, context)) {
        await symlink(raw, destinationPath);
        return;
      }
    }
    const mapped = await mappedNodeModulesTarget(resolved, context);
    if (mapped !== null) {
      const linkTarget = relative(dirname(destinationPath), mapped);
      await symlink(linkTarget === "" ? "." : linkTarget, destinationPath);
      return;
    }
    let targetInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      targetInfo = await stat(resolved);
    } catch (error) {
      if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return;
      throw error;
    }
    await symlink(resolved, destinationPath, symlinkType(targetInfo));
    return;
  }
  await symlink(sourcePath, destinationPath, symlinkType(info));
}

/**
 * Record the platform marker provisioning just wrote into a dependency dir: its
 * workspace-relative path and the sha256 of its exact bytes, so the artifact predicate can
 * later prove the marker is still the generated one (the filename alone proves nothing).
 */
async function writtenMarkerRecord(
  destinationModules: string,
  manifestPath: string,
): Promise<ProvisionMarkerRecord | undefined> {
  try {
    const bytes = await readFile(join(destinationModules, PLATFORM_MARKER_FILE));
    return {
      path: `${manifestPath}/${PLATFORM_MARKER_FILE}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch {
    return undefined;
  }
}

/** Write the private platform/source marker in the new tree's own real node_modules directory. */
async function writePlatformMarker(
  destinationModules: string,
  platform: string,
  sourceRootReal: string,
): Promise<void> {
  await writeFile(
    join(destinationModules, PLATFORM_MARKER_FILE),
    `${JSON.stringify({ signature: platform, source: sourceRootReal }, null, 2)}\n`,
  );
}

/**
 * Create a real `node_modules` directory whose entries link into the source tree. A single root
 * `node_modules` symlink is deliberately not used: Git's ignored-directory discovery and the
 * verifier preparer need a real directory, recursing into `@scope` directories the same way.
 * Source entries that are symlinks keep their raw target only when it is reachable in the new
 * workspace; other existing targets are linked through a mapped new-tree path or by resolved
 * source path, and missing ones skipped. Returns false without creating the destination when the
 * source tree has no entries.
 */
async function linkDependencyDir(
  sourceModules: string,
  destinationModules: string,
  workspaceRoot: string,
  platform: string,
  sourceRootReal: string,
): Promise<boolean> {
  const entries = (await readdir(sourceModules, { withFileTypes: true }))
    .filter((entry) => entry.name !== PLATFORM_MARKER_FILE)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (entries.length === 0) return false;
  const sourceModulesReal = await realpath(sourceModules);
  const context: LinkContext = {
    sourceModules,
    sourceModulesReal,
    destinationModules,
    workspaceRoot,
    mirroredEntries: new Set(entries.map((entry) => entry.name)),
  };
  await mkdir(destinationModules, { recursive: true });
  for (const entry of entries) {
    const sourcePath = join(sourceModules, entry.name);
    const destinationPath = join(destinationModules, entry.name);
    const info = await lstat(sourcePath);
    if (entry.name.startsWith("@") && !info.isSymbolicLink() && info.isDirectory()) {
      await mkdir(destinationPath);
      const children = (await readdir(sourcePath, { withFileTypes: true })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const child of children) {
        if (child.name === PLATFORM_MARKER_FILE) continue;
        const childSource = join(sourcePath, child.name);
        const childInfo = await lstat(childSource);
        await linkSourceEntry(childSource, join(destinationPath, child.name), childInfo, context);
      }
      continue;
    }
    await linkSourceEntry(sourcePath, destinationPath, info, context);
  }
  await writePlatformMarker(destinationModules, platform, sourceRootReal);
  return true;
}

async function copyWithFallback(
  sourceModules: string,
  destinationModules: string,
): Promise<CopyTreeResult> {
  try {
    return await copyTree(sourceModules, destinationModules, "clone");
  } catch {
    if (await pathExists(destinationModules)) {
      await rm(destinationModules, { recursive: true, force: true });
    }
    return await copyTree(sourceModules, destinationModules, "private");
  }
}

/**
 * Make one dependency directory available in `workspaceRoot` using the configured strategy.
 * Returns the manifest entry, or `undefined` when the source has no dependency tree, the source
 * tree is empty or the destination already holds a tree.
 *
 * The default `symlink` strategy never fails creation when reuse cannot be validated: it falls
 * back automatically to a reflink clone and then a private copy, recording the applied strategy.
 */
export async function provisionDependencyDir(
  sourceRoot: string,
  workspaceRoot: string,
  relativeDir: string,
  strategy: NodeModulesStrategy,
  platform: string = platformSignature(),
): Promise<ProvisionManifestEntry | undefined> {
  const sourceModules = joinRelative(sourceRoot, relativeDir);
  if (!(await isReadableDirectory(sourceModules))) return undefined;
  const destinationModules = joinRelative(workspaceRoot, relativeDir);
  if (await pathExists(destinationModules)) return undefined;
  const sourceRootReal = await realpath(sourceRoot).catch(() => sourceRoot);
  const manifestPath = sep === "/" ? relativeDir : relativeDir.split(sep).join("/");

  if (strategy === "symlink") {
    const validation = await validateDependencyReuse(
      sourceRoot,
      workspaceRoot,
      relativeDir,
      platform,
    );
    if (validation.ok) {
      try {
        const materialized = await linkDependencyDir(
          sourceModules,
          destinationModules,
          workspaceRoot,
          platform,
          sourceRootReal,
        );
        if (!materialized) return undefined;
        const marker = await writtenMarkerRecord(destinationModules, manifestPath);
        const digest = await computeTreeDigest(destinationModules, "symlink");
        return {
          strategy: "symlink",
          path: manifestPath,
          ...(digest !== null ? { digest } : {}),
          ...(marker ? { marker } : {}),
        };
      } catch {
        if (await pathExists(destinationModules)) {
          await rm(destinationModules, { recursive: true, force: true });
        }
      }
    }
    const {
      strategy: applied,
      bytes,
      materialized,
      fileDigests,
    } = await copyWithFallback(sourceModules, destinationModules);
    if (!materialized) return undefined;
    await writePlatformMarker(destinationModules, platform, sourceRootReal);
    const marker = await writtenMarkerRecord(destinationModules, manifestPath);
    const digest = await computeTreeDigest(destinationModules, applied, fileDigests);
    return {
      strategy: applied,
      path: manifestPath,
      bytes,
      ...(digest !== null ? { digest } : {}),
      ...(marker ? { marker } : {}),
    };
  }

  const {
    strategy: applied,
    bytes,
    materialized,
    fileDigests,
  } = await copyTree(sourceModules, destinationModules, strategy);
  if (!materialized) return undefined;
  await writePlatformMarker(destinationModules, platform, sourceRootReal);
  const marker = await writtenMarkerRecord(destinationModules, manifestPath);
  const digest = await computeTreeDigest(destinationModules, applied, fileDigests);
  return {
    strategy: applied,
    path: manifestPath,
    bytes,
    ...(digest !== null ? { digest } : {}),
    ...(marker ? { marker } : {}),
  };
}

/** Make root `node_modules` available, preserving the dedicated public entry point. */
export async function provisionNodeModules(
  sourceRoot: string,
  workspaceRoot: string,
  strategy: NodeModulesStrategy,
  platform: string = platformSignature(),
): Promise<ProvisionManifestEntry | undefined> {
  return provisionDependencyDir(sourceRoot, workspaceRoot, "node_modules", strategy, platform);
}

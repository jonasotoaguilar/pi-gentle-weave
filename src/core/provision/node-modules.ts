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
  stat,
  symlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { ProvisionError } from "./errors.ts";
import type { NodeModulesStrategy, ProvisionManifestEntry } from "./types.ts";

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

/**
 * Decide whether a source `node_modules` may be reused by `workspaceRoot` through a symlink.
 * Lockfiles, manifests, package manager, platform/ABI marker and local dependency resolution must
 * all agree; a plain symlink is only an optimization, never an immutability boundary.
 */
export async function validateNodeModulesReuse(
  sourceRoot: string,
  workspaceRoot: string,
  platform: string = platformSignature(),
): Promise<ReuseValidation> {
  const sourceModules = join(sourceRoot, "node_modules");
  if (!(await isReadableDirectory(sourceModules))) {
    return { ok: false, reasons: ["source node_modules is missing or unreadable"] };
  }
  const reasons: string[] = [];

  const sourceLockfiles = new Set<string>();
  const targetLockfiles = new Set<string>();
  let matchingLockfile = false;
  for (const name of LOCKFILES) {
    const sourceText = await readTextOrNull(join(sourceRoot, name));
    const targetText = await readTextOrNull(join(workspaceRoot, name));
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

  const sourcePackageRaw = await readTextOrNull(join(sourceRoot, "package.json"));
  const targetPackageRaw = await readTextOrNull(join(workspaceRoot, "package.json"));
  if (sourcePackageRaw !== targetPackageRaw) reasons.push("manifest mismatch: package.json");
  for (const name of MANIFEST_FILES) {
    if (name === "package.json") continue;
    const sourceText = await readTextOrNull(join(sourceRoot, name));
    const targetText = await readTextOrNull(join(workspaceRoot, name));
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

  const targetDependencySpecs = await readDependencySpecs(join(workspaceRoot, "package.json"));
  for (const [name, spec] of targetDependencySpecs) {
    if (localDependencySpec(spec)) continue;
    if (!(await pathExists(join(sourceModules, name)))) {
      reasons.push(`dependency not resolved in source node_modules: ${name}`);
    }
  }

  const markerRaw = await readTextOrNull(join(sourceModules, PLATFORM_MARKER_FILE));
  if (markerRaw === null) {
    reasons.push("platform marker missing from source node_modules");
  } else {
    try {
      const marker = JSON.parse(markerRaw) as { signature?: unknown };
      if (marker.signature !== platform) reasons.push("platform mismatch");
    } catch {
      reasons.push("platform marker is invalid");
    }
  }

  return { ok: reasons.length === 0, reasons };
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

async function collectTree(root: string, prefix = ""): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [];
  const children = (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const child of children) {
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
): Promise<{ strategy: "private" | "clone"; bytes: number }> {
  const entries = await collectTree(sourceModules);
  const files = entries.filter((entry) => entry.kind === "file");
  let strategy: "private" | "clone" = "private";

  const copyRegularFile = async (relativePath: string, flags: number): Promise<void> => {
    const destination = join(destinationModules, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(sourceModules, relativePath), destination, flags);
    const info = await lstat(join(sourceModules, relativePath));
    await chmod(destination, info.mode & 0o777);
  };

  if (requested === "clone" && files.length > 0) {
    const probe = files[0];
    if (probe !== undefined) {
      try {
        await copyRegularFile(probe.relativePath, constants.COPYFILE_FICLONE_FORCE);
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
    await copyRegularFile(entry.relativePath, flags);
  }

  const bytes = files.reduce((total, entry) => total + entry.size, 0);
  return { strategy, bytes };
}

/**
 * Make dependencies available in `workspaceRoot` using the configured strategy.
 * Returns the manifest entry, or `undefined` when the source has no dependency tree.
 */
export async function provisionNodeModules(
  sourceRoot: string,
  workspaceRoot: string,
  strategy: NodeModulesStrategy,
  platform: string = platformSignature(),
): Promise<ProvisionManifestEntry | undefined> {
  const sourceModules = join(sourceRoot, "node_modules");
  if (!(await isReadableDirectory(sourceModules))) return undefined;
  const destinationModules = join(workspaceRoot, "node_modules");
  if (await pathExists(destinationModules)) return undefined;

  if (strategy === "symlink") {
    const validation = await validateNodeModulesReuse(sourceRoot, workspaceRoot, platform);
    if (!validation.ok) {
      throw new ProvisionError(
        "node-modules-reuse-invalid",
        `node_modules symlink reuse refused: ${validation.reasons.join("; ")}`,
        "node_modules",
        validation.reasons,
      );
    }
    await symlink(
      await realpath(sourceModules),
      destinationModules,
      process.platform === "win32" ? "junction" : "dir",
    );
    return { strategy: "symlink", path: "node_modules" };
  }

  const { strategy: applied, bytes } = await copyTree(sourceModules, destinationModules, strategy);
  return { strategy: applied, path: "node_modules", bytes };
}

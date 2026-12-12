/**
 * Deterministic repository fixtures for the PRD section 13 matrix.
 *
 * Each fixture is a real Git repository under the system temp directory: a flat or monorepo
 * layout, the staged/unstaged/untracked/deleted/binary/mode/symlink cases, and ODD documents with
 * more than one feature. Nothing is created inside the project checkout, and the harness removes
 * every directory it created.
 */

import { chmod, mkdtemp, readFile, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitAll, git, makeRepo, writeFileAt } from "../core/git/helpers.ts";
import { headRevision, indexEntries, statusEntries, worktreePaths } from "./inspect.ts";
import { writeOddFeatures } from "./odd.ts";

export type FixtureLayout = "flat" | "monorepo";

/**
 * Repository-relative paths of the working-tree cases. They live outside the layout directories,
 * so the same names apply to a flat and to a monorepo fixture.
 */
export const DIRTY_CASES = {
  /** Tracked, modified and staged. */
  staged: "dirty/staged.txt",
  /** Tracked, modified, unstaged. */
  unstaged: "dirty/unstaged.txt",
  /** Not tracked at all. */
  untracked: "dirty/untracked.txt",
  /** Tracked at the base revision, deleted from the working tree. */
  deleted: "dirty/deleted.txt",
  /** Tracked binary content, modified. */
  binary: "dirty/payload.bin",
  /** Tracked mode change: 100644 at the base revision, executable afterwards. */
  mode: "dirty/run.sh",
  /** Untracked symbolic link. */
  symlink: "dirty/current",
} as const;

const COMMON_FILES: Readonly<Record<string, string | Buffer>> = {
  "README.md": "# fixture repository\n",
  ".gitignore": "node_modules/\ndist/\n",
  "dirty/staged.txt": "original\n",
  "dirty/unstaged.txt": "original\n",
  "dirty/deleted.txt": "delete me\n",
  "dirty/payload.bin": Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]),
  "dirty/run.sh": "#!/bin/sh\necho original\n",
  "docs/usage.md": "# usage\n",
};

const FLAT_FILES: Readonly<Record<string, string>> = {
  "package.json": '{\n  "name": "fixture-flat",\n  "private": true\n}\n',
  "src/index.ts": "export const index = 1;\n",
  "src/lib/util.ts": "export const util = 1;\n",
};

const MONOREPO_FILES: Readonly<Record<string, string>> = {
  "package.json":
    '{\n  "name": "fixture-monorepo",\n  "private": true,\n  "workspaces": [\n    "packages/*",\n    "apps/*"\n  ]\n}\n',
  "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - apps/*\n",
  "packages/app/package.json": '{\n  "name": "@fixture/app",\n  "private": true\n}\n',
  "packages/app/src/main.ts": "export const main = 1;\n",
  "packages/lib/package.json": '{\n  "name": "@fixture/lib",\n  "private": true\n}\n',
  "packages/lib/src/index.ts": "export const lib = 1;\n",
  "apps/web/package.json": '{\n  "name": "@fixture/web",\n  "private": true\n}\n',
  "apps/web/src/main.ts": "export const web = 1;\n",
};

/** Files of the flat layout, exported so a test can assert on a known path. */
export function flatLayoutFiles(): Readonly<Record<string, string>> {
  return FLAT_FILES;
}

/** Files of the monorepo layout, exported so a test can assert on a known path. */
export function monorepoLayoutFiles(): Readonly<Record<string, string>> {
  return MONOREPO_FILES;
}

export interface FixtureRepositoryOptions {
  /** Repository layout; `flat` by default. */
  layout?: FixtureLayout;
  /** Apply the dirty working-tree cases after the base commit. */
  dirty?: boolean;
  /** Additional repository-relative files written before the base commit. */
  files?: Readonly<Record<string, string | Buffer>>;
  /** ODD feature slugs written as `odd/tasks/<slug>.md` before the base commit. */
  oddFeatures?: readonly string[];
  /** Commit message of the base revision. */
  baseMessage?: string;
}

export interface FixtureRepository {
  /** Temp directory that owns the repository and any sibling workspace. */
  root: string;
  repo: string;
  layout: FixtureLayout;
  /** Base revision every workspace of this fixture forks from. */
  baseRevision: string;
  /** Slug -> repository-relative ODD document path, empty when none were requested. */
  oddFiles: Readonly<Record<string, string>>;
  git(args: string[]): Promise<string>;
  read(relativePath: string): Promise<string>;
  headRevision(): Promise<string>;
  indexEntries(): Promise<Map<string, string>>;
  statusEntries(): Promise<string[]>;
  worktreePaths(): Promise<string[]>;
  dispose(): Promise<void>;
}

async function applyDirtyCases(repo: string): Promise<void> {
  await writeFileAt(repo, DIRTY_CASES.staged, "staged change\n");
  await git(repo, ["add", DIRTY_CASES.staged]);
  await writeFileAt(repo, DIRTY_CASES.unstaged, "unstaged change\n");
  await writeFileAt(repo, DIRTY_CASES.untracked, "untracked\n");
  await unlink(join(repo, DIRTY_CASES.deleted));
  await writeFileAt(repo, DIRTY_CASES.binary, Buffer.from([0x00, 0x09, 0x42, 0x00, 0x7f]));
  await chmod(join(repo, DIRTY_CASES.mode), 0o755);
  await symlink("staged.txt", join(repo, DIRTY_CASES.symlink));
}

/**
 * Create one fixture repository in a fresh temp directory.
 * The caller owns the returned root and disposes it; most tests use `createFixtureHarness()`.
 */
export async function createFixtureRepository(
  options: FixtureRepositoryOptions = {},
): Promise<FixtureRepository> {
  const base = await makeRepo();
  const repo = base.repo;
  const layout = options.layout ?? "flat";
  const layoutFiles = layout === "monorepo" ? MONOREPO_FILES : FLAT_FILES;

  for (const [path, content] of Object.entries({
    ...COMMON_FILES,
    ...layoutFiles,
    ...(options.files ?? {}),
  })) {
    await writeFileAt(repo, path, content);
  }
  const oddFiles =
    options.oddFeatures === undefined ? {} : await writeOddFeatures(repo, options.oddFeatures);
  const baseRevision = await commitAll(repo, options.baseMessage ?? "fixture base");
  if (options.dirty === true) await applyDirtyCases(repo);

  return {
    root: base.root,
    repo,
    layout,
    baseRevision,
    oddFiles,
    git: (args: string[]) => git(repo, args),
    read: (relativePath: string) => readFile(join(repo, relativePath), "utf8"),
    headRevision: () => headRevision(repo),
    indexEntries: () => indexEntries(repo),
    statusEntries: () => statusEntries(repo),
    worktreePaths: () => worktreePaths(repo),
    dispose: async () => {
      await rm(base.root, { recursive: true, force: true });
    },
  };
}

export interface FixtureHarness {
  repository(options?: FixtureRepositoryOptions): Promise<FixtureRepository>;
  /** Fresh temp directory for state (registry and locks) outside the worktree. */
  tempDir(prefix?: string): Promise<string>;
  /** Remove every directory this harness created. */
  cleanup(): Promise<void>;
}

/** Harness that tracks everything it creates so one teardown keeps the suite clean. */
export function createFixtureHarness(): FixtureHarness {
  const repositories: FixtureRepository[] = [];
  const dirs = new Set<string>();
  return {
    async repository(options: FixtureRepositoryOptions = {}) {
      const fixture = await createFixtureRepository(options);
      repositories.push(fixture);
      return fixture;
    },
    async tempDir(prefix = "pi-ws-fixture-") {
      const dir = await mkdtemp(join(tmpdir(), prefix));
      dirs.add(dir);
      return dir;
    },
    async cleanup() {
      for (const fixture of repositories.splice(0, repositories.length)) {
        await fixture.dispose();
      }
      if (dirs.size === 0) return;
      for (const dir of dirs) await rm(dir, { recursive: true, force: true });
      dirs.clear();
    },
  };
}

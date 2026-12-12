import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Deterministic, isolated Git environment for fixtures (ignores user/system config). */
export const testGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: testGitEnv,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  return stdout;
}

export async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

export interface TestRepo {
  /** Temporary directory that owns the repository and any sibling worktrees. */
  root: string;
  repo: string;
}

/** Create an initialized repository with a commit identically configured. */
export async function makeRepo(): Promise<TestRepo> {
  const root = await mkdtemp(join(tmpdir(), "pi-ws-git-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await git(repo, ["config", "tag.gpgsign", "false"]);
  return { root, repo };
}

export async function writeFileAt(repo: string, relativePath: string, content: string | Buffer) {
  const target = join(repo, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

export async function commitAll(repo: string, message = "commit"): Promise<string> {
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", message]);
  return (await git(repo, ["rev-parse", "HEAD"])).trim();
}

export async function readIndexBytes(repo: string): Promise<Buffer> {
  const gitDir = (await git(repo, ["rev-parse", "--absolute-git-dir"])).trim();
  return readFile(join(gitDir, "index"));
}

export async function readText(repo: string, relativePath: string): Promise<string> {
  return readFile(join(repo, relativePath), "utf8");
}

export function createHarness() {
  const roots = new Set<string>();
  return {
    async repo(): Promise<TestRepo> {
      const fixture = await makeRepo();
      roots.add(fixture.root);
      return fixture;
    },
    async tempDir(prefix = "pi-ws-git-"): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), prefix));
      roots.add(dir);
      return dir;
    },
    async cleanup(): Promise<void> {
      for (const dir of roots) {
        await rm(dir, { recursive: true, force: true });
      }
      roots.clear();
    },
  };
}

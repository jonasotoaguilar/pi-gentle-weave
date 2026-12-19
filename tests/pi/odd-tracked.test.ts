import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runGit as libRunGit } from "../../lib/git/index.ts";
import {
  disableOddVersioning,
  enableOddVersioning,
  getOddTrackedStatus,
} from "../../lib/odd-tracked.ts";
import { commitAll, createHarness, git, tryGit, writeFileAt } from "../core/git/helpers.ts";

// Real-git engine cases (S5): the local exclude lives in the common info/exclude,
// project/global policy is never touched, symlinks are never staged/exposed.
const harness = createHarness();
let repo = "";
let root = "";
let prevGlobal: string | undefined;
let prevNoSystem: string | undefined;

const isolatedRunGit = (
  cwd: string,
  args: readonly string[],
  options?: Parameters<typeof libRunGit>[2],
) =>
  libRunGit(cwd, args, {
    ...options,
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });
const opts = { runGit: isolatedRunGit };

beforeAll(() => {
  prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
});
beforeEach(async () => {
  const fixture = await harness.repo();
  repo = fixture.repo;
  root = fixture.root;
});
afterEach(async () => {
  await harness.cleanup();
});

async function infoExcludePath(cwd: string): Promise<string> {
  return (
    await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  ).trim();
}
async function excludeText(cwd: string): Promise<string> {
  return readFile(await infoExcludePath(cwd), "utf8").catch(() => "");
}
function countLine(text: string, line: string): number {
  return text.split("\n").filter((l) => l === line).length;
}
async function versionedOdd(): Promise<void> {
  await writeFileAt(repo, "odd/tasks/feature.md", "# Feature\n");
  await writeFileAt(repo, "README.md", "hi\n");
  await commitAll(repo, "versioned odd");
}

describe("odd-tracked engine (S1/S5)", () => {
  it("off on a versioned repo untracks odd files, keeps them on disk; after commit status is clean and odd is ignored; on stages them again", async () => {
    await versionedOdd();
    expect((await getOddTrackedStatus(repo, opts)).state).toBe("on");

    const off = await disableOddVersioning(repo, opts);
    expect(off.ok).toBe(true);
    expect(off.state).toBe("off");
    expect(off.message).toContain("versioning: off");
    const exclude = await excludeText(repo);
    expect(countLine(exclude, "# pi-workspaces: shared odd")).toBe(1);
    expect(countLine(exclude, "/odd/")).toBe(1);
    // Staged deletion, file still on disk.
    expect(await git(repo, ["ls-files", "--", "odd"])).toBe("");
    expect(await git(repo, ["diff", "--cached", "--name-only"])).toContain("odd/tasks/feature.md");
    expect(await readFile(join(repo, "odd/tasks/feature.md"), "utf8")).toBe("# Feature\n");
    expect((await getOddTrackedStatus(repo, opts)).state).toBe("off");

    await git(repo, ["commit", "-q", "-m", "untrack odd"]);
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    expect(await tryGit(repo, ["check-ignore", "-q", "--", "odd/tasks"])).not.toBeNull();

    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    expect(on.state).toBe("on");
    expect(countLine(await excludeText(repo), "/odd/")).toBe(0);
    expect(await git(repo, ["diff", "--cached", "--name-only"])).toContain("odd/tasks/feature.md");
    await commitAll(repo, "track odd again");
    expect(await git(repo, ["ls-files", "--", "odd"])).toContain("odd/tasks/feature.md");
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    expect((await getOddTrackedStatus(repo, opts)).state).toBe("on");
  });

  it("repeated off/on is idempotent (one marked rule, no duplicates)", async () => {
    await versionedOdd();
    await disableOddVersioning(repo, opts);
    const again = await disableOddVersioning(repo, opts);
    expect(again.ok).toBe(true);
    expect(countLine(await excludeText(repo), "/odd/")).toBe(1);
    expect(countLine(await excludeText(repo), "# pi-workspaces: shared odd")).toBe(1);

    expect((await enableOddVersioning(repo, opts)).ok).toBe(true);
    expect((await enableOddVersioning(repo, opts)).ok).toBe(true);
    expect(countLine(await excludeText(repo), "/odd/")).toBe(0);
    // The never-committed untracking is undone by re-adding: the index tracks
    // the file again and matches HEAD, so the tree is clean.
    expect(await git(repo, ["ls-files", "--", "odd"])).toContain("odd/tasks/feature.md");
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("project .gitignore odd/ policy: on reports policy, stages nothing, .gitignore byte-identical both ways", async () => {
    await writeFileAt(repo, ".gitignore", "odd/\n");
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "ignore odd");
    await writeFileAt(repo, "odd/tasks/local.md", "# Local\n");
    const before = await readFile(join(repo, ".gitignore"), "utf8");

    const status = await getOddTrackedStatus(repo, opts);
    expect(status.state).toBe("never");
    expect(status.message).toContain("never");
    expect(status.message).toContain("gitignore");

    const off = await disableOddVersioning(repo, opts);
    expect(off.ok).toBe(true);
    expect(countLine(await excludeText(repo), "/odd/")).toBe(1);
    expect(await readFile(join(repo, ".gitignore"), "utf8")).toBe(before);

    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    expect(on.state).toBe("never");
    expect(on.message).toContain("gitignore");
    expect(countLine(await excludeText(repo), "/odd/")).toBe(0);
    expect((await git(repo, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    expect(await git(repo, ["ls-files", "--", "odd"])).toBe("");
    expect(await readFile(join(repo, ".gitignore"), "utf8")).toBe(before);
    expect(await readFile(join(repo, "odd/tasks/local.md"), "utf8")).toBe("# Local\n");
  });

  it("global core.excludesFile odd/ policy: on reports policy, stages nothing, global file byte-identical", async () => {
    const globalIgnore = join(root, "global-gitignore");
    await writeFile(globalIgnore, "odd/\n");
    await git(repo, ["config", "core.excludesFile", globalIgnore]);
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "odd/tasks/local.md", "# Local\n");
    const globalBefore = await readFile(globalIgnore, "utf8");

    const status = await getOddTrackedStatus(repo, opts);
    expect(status.state).toBe("never");

    expect((await disableOddVersioning(repo, opts)).ok).toBe(true);
    expect(countLine(await excludeText(repo), "/odd/")).toBe(1);
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    expect(on.state).toBe("never");
    expect(on.message.toLowerCase()).toContain("global");
    expect((await git(repo, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    expect(await readFile(globalIgnore, "utf8")).toBe(globalBefore);
    expect(existsSync(join(repo, ".gitignore"))).toBe(false);
  });

  it("shared odd/tasks symlink: off hides it; on refuses (leaving local rule intact) when no policy hides it", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    const target = join(root, "shared-tasks");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "shared.md"), "# Shared\n");
    await mkdir(join(repo, "odd"), { recursive: true });
    await symlink(target, join(repo, "odd/tasks"), "dir");
    await writeFileAt(repo, "odd/regular.md", "# Regular\n");

    const off = await disableOddVersioning(repo, opts);
    expect(off.ok).toBe(true);
    expect(await tryGit(repo, ["check-ignore", "-q", "--", "odd/tasks"])).not.toBeNull();
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");

    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(false);
    expect(on.message).toContain("odd/tasks");
    expect(on.message).toContain("symlink");
    // Local rule intact, nothing staged (regular file included), symlink preserved.
    expect(countLine(await excludeText(repo), "/odd/")).toBe(1);
    expect((await git(repo, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    expect((await lstat(join(repo, "odd/tasks"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(target, "shared.md"), "utf8")).toBe("# Shared\n");
  });

  it("shared odd/tasks symlink in a linked worktree refuses on from the primary too", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    const wt = join(root, "linked");
    await git(repo, ["worktree", "add", "-q", wt]);
    const target = join(root, "shared-tasks2");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "s.md"), "# S\n");
    await mkdir(join(wt, "odd"), { recursive: true });
    await symlink(target, join(wt, "odd/tasks"), "dir");

    expect((await disableOddVersioning(repo, opts)).ok).toBe(true);
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(false);
    expect(on.message).toContain("symlink");
    expect(countLine(await excludeText(repo), "/odd/")).toBe(1);
  });

  it("regular symlink files under odd/ are never staged by on", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await writeFileAt(repo, "target.md", "# Target\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "odd/real.md", "# Real\n");
    await symlink(join(repo, "target.md"), join(repo, "odd/link.md"));
    // A symlinked dir below odd/ is skipped wholesale.
    const outside = join(root, "outside-dir");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "inside.md"), "# Inside\n");
    await symlink(outside, join(repo, "odd/linkdir"), "dir");

    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    const staged = await git(repo, ["diff", "--cached", "--name-only"]);
    expect(staged).toContain("odd/real.md");
    expect(staged).not.toContain("link.md");
    expect(staged).not.toContain("linkdir");
    expect(await git(repo, ["ls-files", "--stage", "--", "odd"])).not.toContain("120000");
  });

  it("outside a git repository: status is not-git and on/off fail without writes", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    const status = await getOddTrackedStatus(plain, opts);
    expect(status.state).toBe("not-git");
    const on = await enableOddVersioning(plain, opts);
    expect(on.ok).toBe(false);
    expect(on.message.toLowerCase()).toContain("not a git");
    const off = await disableOddVersioning(plain, opts);
    expect(off.ok).toBe(false);
    expect(existsSync(join(plain, ".git"))).toBe(false);
    expect(existsSync(join(plain, ".gitignore"))).toBe(false);
  });

  it("works from a linked worktree against the common info/exclude (S4)", async () => {
    await versionedOdd();
    const wt = join(root, "linked2");
    await git(repo, ["worktree", "add", "-q", wt]);
    const off = await disableOddVersioning(wt, opts);
    expect(off.ok).toBe(true);
    expect(countLine(await excludeText(repo), "/odd/")).toBe(1);
    expect(await git(wt, ["ls-files", "--", "odd"])).toBe("");
    expect(await readFile(join(wt, "odd/tasks/feature.md"), "utf8")).toBe("# Feature\n");
    const on = await enableOddVersioning(wt, opts);
    expect(on.ok).toBe(true);
    expect(countLine(await excludeText(repo), "/odd/")).toBe(0);
    expect(await git(wt, ["ls-files", "--", "odd"])).toContain("odd/tasks/feature.md");
  });
});

describe("odd-tracked verifier regressions (C1-C3)", () => {
  it("C1: literal staging of note*.md does not stage the matching symlink", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "odd/tasks/note*.md", "# Note\n");
    await symlink(join(repo, "odd/tasks/note*.md"), join(repo, "odd/tasks/note-link.md"));
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    expect(on.stagedFiles).toEqual(["odd/tasks/note*.md"]);
    expect(await git(repo, ["ls-files", "--", "odd"])).toBe("odd/tasks/note*.md\n");
  });

  it("C1: literal staging of bracket[1].md does not stage the matching symlink", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "odd/tasks/bracket[1].md", "# Bracket\n");
    await symlink(join(repo, "odd/tasks/bracket[1].md"), join(repo, "odd/tasks/bracket1.md"));
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    expect(on.stagedFiles).toEqual(["odd/tasks/bracket[1].md"]);
    expect(await git(repo, ["ls-files", "--", "odd"])).toBe("odd/tasks/bracket[1].md\n");
  });

  it("C2a: committed /odd/ policy before any odd directory exists is never, unchanged", async () => {
    await writeFileAt(repo, ".gitignore", "/odd/\n");
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "ignore odd");
    expect(existsSync(join(repo, "odd"))).toBe(false);
    expect((await getOddTrackedStatus(repo, opts)).state).toBe("never");
    const on = await enableOddVersioning(repo, opts);
    expect(on.state).toBe("never");
    expect(on.stagedFiles).toEqual([]);
    expect(await readFile(join(repo, ".gitignore"), "utf8")).toBe("/odd/\n");
    expect((await git(repo, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  });

  it("C2b: committed !/odd/ negation is not policy; on stages the real local file", async () => {
    await writeFileAt(repo, ".gitignore", "!/odd/\n");
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "negate odd");
    await writeFileAt(repo, "odd/tasks/local.md", "# Local\n");
    expect((await disableOddVersioning(repo, opts)).ok).toBe(true);
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(true);
    expect(on.state).toBe("on");
    expect(on.stagedFiles).toEqual(["odd/tasks/local.md"]);
    expect(await git(repo, ["diff", "--cached", "--name-only"])).toBe("odd/tasks/local.md\n");
    expect(await readFile(join(repo, ".gitignore"), "utf8")).toBe("!/odd/\n");
  });

  it("C2c: opening status does not rewrite the live exclude rule (bytes or mtime)", async () => {
    await versionedOdd();
    expect((await disableOddVersioning(repo, opts)).ok).toBe(true);
    const excludePath = await infoExcludePath(repo);
    const beforeText = await readFile(excludePath, "utf8");
    const old = new Date("2001-02-03T04:05:06.000Z");
    await utimes(excludePath, old, old);
    const beforeStat = await stat(excludePath);
    const status = await getOddTrackedStatus(repo, opts);
    expect(status.state).toBe("off");
    expect(await readFile(excludePath, "utf8")).toBe(beforeText);
    expect((await stat(excludePath)).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("C2d: orphan marker preserves unmarked user rules byte-identically and stages nothing", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    const content = "# pi-workspaces: shared odd\n/unrelated/\n# user rule\n/odd/\n";
    const excludePath = await infoExcludePath(repo);
    await mkdir(dirname(excludePath), { recursive: true });
    await writeFile(excludePath, content);
    await writeFileAt(repo, "odd/tasks/local.md", "# Local\n");
    const on = await enableOddVersioning(repo, opts);
    expect(on.state).toBe("never");
    expect(on.stagedFiles).toEqual([]);
    expect(await readFile(excludePath, "utf8")).toBe(content);
    expect((await git(repo, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    expect(await git(repo, ["ls-files", "--", "odd"])).toBe("");
  });

  it("C3: primary policy must not expose a linked worktree shared symlink on enable", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    const wt = join(root, "linked-policy");
    await git(repo, ["worktree", "add", "-q", "-b", "linked", wt]);
    await writeFileAt(repo, "odd/tasks/shared.md", "# Shared\n");
    await mkdir(join(wt, "odd"), { recursive: true });
    await symlink(join(repo, "odd/tasks"), join(wt, "odd/tasks"), "dir");
    expect((await disableOddVersioning(repo, opts)).ok).toBe(true);
    await writeFileAt(repo, ".gitignore", "/odd/\n");
    await commitAll(repo, "policy ignore odd");
    const excludeBefore = await excludeText(repo);
    expect(countLine(excludeBefore, "/odd/")).toBe(1);
    expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(false);
    expect(on.message).toContain("symlink");
    expect(await excludeText(repo)).toBe(excludeBefore);
    expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
    await git(wt, ["add", "-A"]);
    expect(await git(wt, ["ls-files", "--stage", "--", "odd"])).toBe("");
    expect((await lstat(join(wt, "odd/tasks"))).isSymbolicLink()).toBe(true);
  });

  it("C4: sibling directory-only global excludes /odd/tasks/ does not protect its symlink", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    const wt = join(root, "linked-c4");
    await git(repo, ["worktree", "add", "-q", "-b", "linked-c4", wt]);
    const target = join(root, "shared-tasks-c4");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "shared.md"), "# Shared\n");
    await mkdir(join(wt, "odd"), { recursive: true });
    await symlink(target, join(wt, "odd/tasks"), "dir");
    // The sibling's policy is a directory-only global rule: a trailing slash
    // cannot match the symlink at odd/tasks, so it must not count as hiding it.
    const globalIgnore = join(root, "global-gitignore-c4");
    await writeFile(globalIgnore, "/odd/tasks/\n");
    await git(repo, ["config", "extensions.worktreeConfig", "true"]);
    await git(wt, ["config", "--worktree", "core.excludesFile", globalIgnore]);
    expect((await disableOddVersioning(repo, opts)).ok).toBe(true);
    const excludeBefore = await excludeText(repo);
    expect(countLine(excludeBefore, "/odd/")).toBe(1);
    expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
    const on = await enableOddVersioning(repo, opts);
    expect(on.ok).toBe(false);
    expect(on.message).toContain("symlink");
    expect(await excludeText(repo)).toBe(excludeBefore);
    expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
    await git(wt, ["add", "-A"]);
    expect(await git(wt, ["ls-files", "--stage", "--", "odd"])).toBe("");
    expect((await git(repo, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  });
});

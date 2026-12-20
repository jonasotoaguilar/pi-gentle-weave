import { existsSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bashWriteTargets } from "../../../lib/bash-writes.ts";
import { createWorktree, resolveRepository, runGit } from "../../../lib/git/index.ts";
import { newId, shortId } from "../../../lib/ids.ts";
import {
  closeWorkspace,
  createOrReuseOddWorkspace,
  createRootWorkspace,
  defaultGitOps,
  forceCloseWorkspace,
  LifecycleError,
  reconcileOnStartup,
  relocateWorkspace,
  removeWorkspace,
} from "../../../lib/lifecycle/index.ts";
import { detectOddLayout, ensureSharedOdd } from "../../../lib/lifecycle/odd-shared.ts";
import { collectWorkState } from "../../../lib/lifecycle/workstate.ts";
import { bindOdd, findOddOwner } from "../../../lib/session/bind.ts";
import { restoreArchivedWorkspace } from "../../../lib/session/index.ts";
import { loadOddRows, workspaceOddDocumentPaths } from "../../../lib/tui/odd.ts";
import { commitAll, git, tryGit, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function infoExcludePath(cwd: string): Promise<string> {
  return (
    await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  ).trim();
}

/** Refined layout: real `<ws>/odd` dir, symlink only at `<ws>/odd/tasks` → primary's. */
async function expectSharedOdd(workspacePath: string): Promise<void> {
  const odd = await lstat(join(workspacePath, "odd"));
  expect(odd.isDirectory()).toBe(true);
  expect(odd.isSymbolicLink()).toBe(false);
  const tasks = join(workspacePath, "odd/tasks");
  expect((await lstat(tasks)).isSymbolicLink()).toBe(true);
  expect(await realpath(tasks)).toBe(await realpath(join(h.repo, "odd/tasks")));
}

function countLine(text: string, line: string): number {
  return text.split("\n").filter((entry) => entry === line).length;
}

describe("shared odd (T1)", () => {
  it("versioned odd: no symlink, real per-worktree dirs preserved, no exclude mutation", async () => {
    await writeFileAt(h.repo, "odd/tasks/versioned.md", "# Versioned\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "versioned odd");

    const result = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/versioned.md" }),
    );

    expect(result.created).toBe(true);
    const wsOdd = join(result.workspace.path, "odd");
    const oddInfo = await lstat(wsOdd);
    expect(oddInfo.isSymbolicLink()).toBe(false);
    expect(oddInfo.isDirectory()).toBe(true);
    const tasksInfo = await lstat(join(wsOdd, "tasks"));
    expect(tasksInfo.isSymbolicLink()).toBe(false);
    expect(tasksInfo.isDirectory()).toBe(true);
    expect(await readFile(join(wsOdd, "tasks/versioned.md"), "utf8")).toBe("# Versioned\n");
    expect(await git(result.workspace.path, ["status", "--porcelain"])).toBe("");
    const exclude = await readFile(await infoExcludePath(result.workspace.path), "utf8").catch(
      () => "",
    );
    expect(exclude).not.toContain("pi-workspaces: shared odd");
    expect(await detectOddLayout(h.repo)).toBe("versioned");
  });

  it("versioned odd files stay trackable even when a /odd/ exclude line is present", async () => {
    await writeFileAt(h.repo, "odd/tasks/versioned.md", "# Versioned\n");
    await commitAll(h.repo, "versioned odd");
    const result = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/versioned.md" }),
    );
    await appendFile(
      await infoExcludePath(result.workspace.path),
      "# pi-workspaces: shared odd\n/odd/\n",
    );
    await writeFile(join(result.workspace.path, "odd/tasks/versioned.md"), "# Changed\n");
    expect(await git(result.workspace.path, ["status", "--porcelain"])).toContain(
      "odd/tasks/versioned.md",
    );
    await git(result.workspace.path, ["add", "-A"]);
    expect(await git(result.workspace.path, ["diff", "--cached", "--name-only"])).toContain(
      "odd/tasks/versioned.md",
    );
  });

  it("project-gitignored odd: creates primary odd/tasks when missing (no dangling link), real odd dir + tasks symlink, docs shared", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "ignore odd");
    expect(existsSync(join(h.repo, "odd"))).toBe(false);

    const result = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/shared-task.md" }),
    );
    expect(result.created).toBe(true);
    // Primary odd/tasks was created before linking: target exists, never dangling.
    expect((await lstat(join(h.repo, "odd/tasks"))).isDirectory()).toBe(true);
    await expectSharedOdd(result.workspace.path);

    await writeFile(join(result.workspace.path, "odd/tasks/shared-task.md"), "# Shared\n");
    expect(await readFile(join(h.repo, "odd/tasks/shared-task.md"), "utf8")).toBe("# Shared\n");
    await writeFile(join(h.repo, "odd/tasks/from-primary.md"), "# Primary\n");
    expect(await readFile(join(result.workspace.path, "odd/tasks/from-primary.md"), "utf8")).toBe(
      "# Primary\n",
    );

    // .gitignore untouched, and because it already ignores odd/ the common
    // info/exclude is left completely untouched (no pi-workspaces rule appended).
    expect(await readFile(join(h.repo, ".gitignore"), "utf8")).toBe("odd/\n");
    const exclude = await readFile(await infoExcludePath(result.workspace.path), "utf8").catch(
      () => "",
    );
    expect(countLine(exclude, "# pi-workspaces: shared odd")).toBe(0);
    expect(countLine(exclude, "/odd/")).toBe(0);

    // A second (manual root) worktree shares the same docs.
    const second = await createRootWorkspace(h.context({ name: "Second Work" }));
    await expectSharedOdd(second.path);
    expect(await readFile(join(second.path, "odd/tasks/shared-task.md"), "utf8")).toBe(
      "# Shared\n",
    );
  });

  it("gitignored odd is invisible: check-ignore odd/tasks, status clean, add -A stages nothing, commit omits odd", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");

    const result = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/shared.md" }));
    const ws = result.workspace.path;
    await expectSharedOdd(ws);
    expect(await tryGit(ws, ["check-ignore", "-q", "odd/tasks"])).not.toBeNull();
    expect(await git(ws, ["status", "--porcelain"])).toBe("");
    await git(ws, ["add", "-A"]);
    expect((await git(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    await writeFile(join(ws, "README.md"), "changed\n");
    await git(ws, ["add", "-A"]);
    expect(await git(ws, ["diff", "--cached", "--name-only"])).toBe("README.md\n");
    await git(ws, ["commit", "-q", "-m", "readme only"]);
    const shown = await git(ws, ["show", "--name-only", "--format=", "HEAD"]);
    expect(shown).toContain("README.md");
    expect(shown).not.toContain("odd");
  });

  it("unversioned-not-ignored odd: shared and hidden via local /odd/ exclude", async () => {
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "base");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    expect(await detectOddLayout(h.repo)).toBe("shared");

    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await expectSharedOdd(workspace.path);
    expect(await readFile(join(workspace.path, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
    expect(await git(workspace.path, ["status", "--porcelain"])).toBe("");
    expect(await git(h.repo, ["status", "--porcelain"])).toBe("");
    expect(await tryGit(workspace.path, ["check-ignore", "-q", "odd/tasks"])).not.toBeNull();
    await git(workspace.path, ["add", "-A"]);
    expect((await git(workspace.path, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    const exclude = await readFile(await infoExcludePath(workspace.path), "utf8");
    expect(countLine(exclude, "/odd/")).toBe(1);
    // Idempotent: a second ensure appends nothing more, and no .gitignore is created.
    await ensureSharedOdd({ primaryPath: h.repo, workspacePath: workspace.path });
    const again = await readFile(await infoExcludePath(workspace.path), "utf8");
    expect(countLine(again, "/odd/")).toBe(1);
    expect(countLine(again, "# pi-workspaces: shared odd")).toBe(1);
    expect(existsSync(join(h.repo, ".gitignore"))).toBe(false);
  });

  it("globally ignored odd (core.excludesFile): detection is tracked-tree based, still shared, common info/exclude untouched", async () => {
    const globalIgnore = join(h.root, "global-gitignore");
    await writeFile(globalIgnore, "odd/\n");
    await git(h.repo, ["config", "core.excludesFile", globalIgnore]);
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "base");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    // No project .gitignore; the ignore comes only from the global excludes file.
    expect(existsSync(join(h.repo, ".gitignore"))).toBe(false);
    expect(await tryGit(h.repo, ["check-ignore", "-q", "odd/tasks"])).not.toBeNull();
    expect(await detectOddLayout(h.repo)).toBe("shared");

    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await expectSharedOdd(workspace.path);
    expect(await git(workspace.path, ["status", "--porcelain"])).toBe("");
    await git(workspace.path, ["add", "-A"]);
    expect((await git(workspace.path, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    // The global excludes file already ignores odd/, so the common info/exclude
    // must NOT be modified at all.
    const exclude = await readFile(await infoExcludePath(workspace.path), "utf8").catch(() => "");
    expect(countLine(exclude, "/odd/")).toBe(0);
    expect(countLine(exclude, "# pi-workspaces: shared odd")).toBe(0);
    expect(await readFile(globalIgnore, "utf8")).toBe("odd/\n");
  });

  it("is idempotent: correct tasks symlink is a no-op and exclude rule not duplicated", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));

    const again = await ensureSharedOdd({ primaryPath: h.repo, workspacePath: workspace.path });
    expect(again.layout).toBe("shared");
    expect(again.linked).toBe(true);
    await expectSharedOdd(workspace.path);
    // Project .gitignore already ignores odd/, so info/exclude stays untouched.
    const exclude = await readFile(await infoExcludePath(workspace.path), "utf8").catch(() => "");
    expect(countLine(exclude, "/odd/")).toBe(0);
    expect(countLine(exclude, "# pi-workspaces: shared odd")).toBe(0);
  });

  it("foreign tasks symlink in shared mode is left intact and fails closed", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    const foreign = join(h.root, "foreign-odd");
    await mkdir(join(foreign, "tasks"), { recursive: true });
    await writeFile(join(foreign, "tasks/keep.md"), "# Keep\n");
    await rm(join(workspace.path, "odd/tasks"));
    await symlink(join(foreign, "tasks"), join(workspace.path, "odd/tasks"), "dir");

    await expect(
      ensureSharedOdd({ primaryPath: h.repo, workspacePath: workspace.path }),
    ).rejects.toBeInstanceOf(LifecycleError);
    expect((await lstat(join(workspace.path, "odd/tasks"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(workspace.path, "odd/tasks"))).toBe(
      await realpath(join(foreign, "tasks")),
    );
    expect(await readFile(join(foreign, "tasks/keep.md"), "utf8")).toBe("# Keep\n");
    expect(await readFile(join(h.repo, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
  });

  it("a symlink at <ws>/odd itself in shared mode is left intact and fails closed", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await rm(join(workspace.path, "odd"), { recursive: true });
    // Removing the real dir (which held only the tasks symlink) must not follow into primary.
    expect(await readFile(join(h.repo, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
    const foreign = join(h.root, "foreign-odd-root");
    await mkdir(join(foreign, "tasks"), { recursive: true });
    await writeFile(join(foreign, "tasks/keep.md"), "# Keep\n");
    await symlink(foreign, join(workspace.path, "odd"), "dir");

    await expect(
      ensureSharedOdd({ primaryPath: h.repo, workspacePath: workspace.path }),
    ).rejects.toBeInstanceOf(LifecycleError);
    expect((await lstat(join(workspace.path, "odd"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(foreign, "tasks/keep.md"), "utf8")).toBe("# Keep\n");
  });

  it("real odd/tasks directory in shared mode is left intact and fails closed", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await rm(join(workspace.path, "odd/tasks"));
    expect(await readFile(join(h.repo, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
    await mkdir(join(workspace.path, "odd/tasks"), { recursive: true });
    await writeFile(join(workspace.path, "odd/tasks/keep.md"), "# Keep\n");

    await expect(
      ensureSharedOdd({ primaryPath: h.repo, workspacePath: workspace.path }),
    ).rejects.toBeInstanceOf(LifecycleError);
    expect((await lstat(join(workspace.path, "odd/tasks"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(workspace.path, "odd/tasks/keep.md"), "utf8")).toBe("# Keep\n");
  });

  it("guarded removal of a shared worktree leaves primary odd/tasks intact", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const result = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/shared.md" }));
    await writeFile(join(result.workspace.path, "odd/tasks/via-worktree.md"), "# Via\n");

    await closeWorkspace(h.context({ workspaceId: result.workspace.id }));

    expect(existsSync(result.workspace.path)).toBe(false);
    expect(await readFile(join(h.repo, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
    expect(await readFile(join(h.repo, "odd/tasks/via-worktree.md"), "utf8")).toBe("# Via\n");
  });

  it("force removal of a shared worktree leaves primary odd/tasks intact", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await writeFile(join(workspace.path, "README.md"), "dirty\n");

    await forceCloseWorkspace(h.context({ workspaceId: workspace.id }));

    expect(existsSync(workspace.path)).toBe(false);
    expect(await readFile(join(h.repo, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
    expect((await lstat(join(h.repo, "odd/tasks"))).isDirectory()).toBe(true);
  });

  it("direct git worktree remove --force does not delete the symlink target contents", async () => {
    await writeFileAt(h.repo, ".gitignore", "odd/\n");
    await commitAll(h.repo, "ignore odd");
    await writeFileAt(h.repo, "odd/tasks/shared.md", "# Shared\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await writeFile(join(workspace.path, "README.md"), "dirty\n");
    const removed = await runGit(h.repo, ["worktree", "remove", "--force", workspace.path], {
      allowFailure: true,
    });
    expect(removed.code).toBe(0);
    expect(await readFile(join(h.repo, "odd/tasks/shared.md"), "utf8")).toBe("# Shared\n");
  });
});

const SHARED_DOC = "# Shared Feature\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | done |\n";

async function ignoreOddRepo(extraGitignore = ""): Promise<void> {
  await writeFileAt(h.repo, ".gitignore", `odd/\n${extraGitignore}`);
  await writeFileAt(h.repo, "README.md", "hi\n");
  await commitAll(h.repo, "ignore odd");
  await writeFileAt(h.repo, "odd/tasks/shared-feature.md", SHARED_DOC);
}

describe("shared odd (T2): restore/reopen/reconcile/move re-assert the link", () => {
  it("restore of a removed shared workspace recreates the worktree with the shared link", async () => {
    await ignoreOddRepo();
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await expectSharedOdd(workspace.path);
    await removeWorkspace(h.context({ workspaceId: workspace.id }));
    expect(existsSync(workspace.path)).toBe(false);
    // Removal never touched the primary documents.
    expect(await readFile(join(h.repo, "odd/tasks/shared-feature.md"), "utf8")).toBe(SHARED_DOC);

    const result = await restoreArchivedWorkspace({
      workspaceId: workspace.id,
      repoPath: h.repo,
      registry: h.registry,
      config: h.config,
      lockDir: h.stateDir,
    });

    expect(result.restored).toBe(true);
    if (!result.restored) throw new Error("restore was refused");
    await expectSharedOdd(result.workspace.path);
    expect(await readFile(join(result.workspace.path, "odd/tasks/shared-feature.md"), "utf8")).toBe(
      SHARED_DOC,
    );
    expect(await git(result.workspace.path, ["status", "--porcelain"])).toBe("");
  });

  it("reopen on reconcile recreates the shared link on a manually recreated worktree", async () => {
    await ignoreOddRepo();
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await removeWorkspace(h.context({ workspaceId: workspace.id }));
    expect(h.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    // The worktree reappears without going through creation: no odd link at all.
    await createWorktree({
      repoPath: h.repo,
      path: workspace.path,
      startPoint: String(workspace.branch),
    });
    expect(existsSync(join(workspace.path, "odd/tasks"))).toBe(false);

    const result = await reconcileOnStartup(h.context());

    expect(result.reopened?.map((record) => record.id)).toEqual([workspace.id]);
    await expectSharedOdd(workspace.path);
    expect(await readFile(join(workspace.path, "odd/tasks/shared-feature.md"), "utf8")).toBe(
      SHARED_DOC,
    );
    expect(await git(workspace.path, ["status", "--porcelain"])).toBe("");
  });

  it("reconcile repairs a missing shared link on an already-present workspace", async () => {
    await ignoreOddRepo();
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await rm(join(workspace.path, "odd/tasks"));

    const result = await reconcileOnStartup(h.context());

    expect(result.finished).toHaveLength(0);
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    await expectSharedOdd(workspace.path);
    expect(await readFile(join(workspace.path, "odd/tasks/shared-feature.md"), "utf8")).toBe(
      SHARED_DOC,
    );
  });

  it("finishing an interrupted creation re-asserts the shared link", async () => {
    await ignoreOddRepo();
    const info = await resolveRepository(h.repo);
    const repository = h.registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    const id = newId();
    const short = shortId(id);
    const path = join(h.root, ".pi-worktrees", `repo-${short}`);
    await createWorktree({
      repoPath: h.repo,
      path,
      branch: `workspace/${short}`,
      startPoint: "HEAD",
    });
    h.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance: "manual",
      displayName: `workspace-${short}`,
      namingSource: "manual",
      lifecycle: "active",
      path,
      branch: `workspace/${short}`,
      baseRevision: (await git(h.repo, ["rev-parse", "HEAD"])).trim(),
    });

    const result = await reconcileOnStartup(h.context());

    expect(result.finished.map((record) => record.id)).toEqual([id]);
    await expectSharedOdd(path);
    expect(await readFile(join(path, "odd/tasks/shared-feature.md"), "utf8")).toBe(SHARED_DOC);
    expect(await git(path, ["status", "--porcelain"])).toBe("");
  });

  it("relocating a shared workspace keeps the absolute link valid and re-asserts a missing link", async () => {
    await ignoreOddRepo();
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await rm(join(workspace.path, "odd/tasks"));
    const target = join(h.root, "relocated", "moved-work");
    await mkdir(join(h.root, "relocated"), { recursive: true });

    const result = await relocateWorkspace(
      h.context({
        workspaceId: workspace.id,
        toPath: target,
        config: testConfig({ relocation: { deferred: false } }),
      }),
    );

    expect(result.relocated).toBe(true);
    await expectSharedOdd(result.workspace.path);
    expect(await readFile(join(result.workspace.path, "odd/tasks/shared-feature.md"), "utf8")).toBe(
      SHARED_DOC,
    );
    expect(await git(result.workspace.path, ["status", "--porcelain"])).toBe("");
    expect(await readFile(join(h.repo, "odd/tasks/shared-feature.md"), "utf8")).toBe(SHARED_DOC);
  });
});

describe("shared odd (T2): branch association, panel helpers and workstate", () => {
  it("registry keeps branch and ODD ownership; panel helpers read the shared docs", async () => {
    await ignoreOddRepo();
    const created = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/shared-feature.md" }),
    );
    const ownerWs = created.workspace;
    expect(created.created).toBe(true);
    expect(ownerWs.branch).toBe("feat/shared-feature");
    expect(ownerWs.primaryOdd).toEqual({ path: "odd/tasks/shared-feature.md", aliases: [] });
    expect(ownerWs.activeOdd).toBe("odd/tasks/shared-feature.md");
    // The create journal payload records where the ODD was born.
    const journal = h.registry.journal
      .list({ operation: "workspace_create" })
      .map((entry) => entry.payload as Record<string, unknown> | null)
      .find((payload) => payload?.oddPath === "odd/tasks/shared-feature.md");
    expect(journal).toMatchObject({ workspaceId: ownerWs.id, branch: "feat/shared-feature" });
    // Ownership resolution still finds the born-here workspace.
    expect(findOddOwner(h.registry, ownerWs.repositoryId, "odd/tasks/shared-feature.md")?.id).toBe(
      ownerWs.id,
    );

    // A second worktree shares the documents but does not steal ownership.
    const second = await createRootWorkspace(h.context({ name: "Second Work" }));
    await expectSharedOdd(second.path);
    const bind = bindOdd({
      workspaceId: second.id,
      oddPath: "odd/tasks/shared-feature.md",
      event: { kind: "confirmed_edit" },
      registry: h.registry,
    });
    expect(bind.action).toBe("offer-switch");
    expect(bind.ownedBy).toBe(ownerWs.id);
    expect(h.registry.workspaces.get(second.id)?.primaryOdd).toBeNull();

    // Panel helpers read through the symlink, including from the second worktree.
    const ownerRecord = h.registry.workspaces.get(ownerWs.id) ?? ownerWs;
    expect(await loadOddRows(ownerRecord)).toEqual([
      { path: "odd/tasks/shared-feature.md", progress: "1/1 tasks", source: "current" },
    ]);
    const secondRecord = h.registry.workspaces.get(second.id) ?? second;
    expect(workspaceOddDocumentPaths(secondRecord)).toContain("odd/tasks/shared-feature.md");

    // After guarded close, the closed workspace falls back to the primary checkout copy.
    await closeWorkspace(h.context({ workspaceId: ownerWs.id }));
    const closedRecord = h.registry.workspaces.get(ownerWs.id);
    if (closedRecord === null) throw new Error("owner record missing");
    expect(await loadOddRows(closedRecord, { repositoryPath: h.repo })).toEqual([
      { path: "odd/tasks/shared-feature.md", progress: "1/1 tasks", source: "historical_snapshot" },
    ]);
    // The primary documents survive the close.
    expect(await readFile(join(h.repo, "odd/tasks/shared-feature.md"), "utf8")).toBe(SHARED_DOC);
  });

  it("two shared worktrees write the same docs; removing one leaves the other intact", async () => {
    await ignoreOddRepo();
    const first = await createRootWorkspace(h.context({ name: "First Work" }));
    const second = await createRootWorkspace(h.context({ name: "Second Work" }));
    await writeFile(join(first.path, "odd/tasks/from-first.md"), "# First\n");
    expect(await readFile(join(second.path, "odd/tasks/from-first.md"), "utf8")).toBe("# First\n");
    await writeFile(join(second.path, "odd/tasks/from-second.md"), "# Second\n");
    expect(await readFile(join(first.path, "odd/tasks/from-second.md"), "utf8")).toBe("# Second\n");
    expect(await git(first.path, ["status", "--porcelain"])).toBe("");
    expect(await git(second.path, ["status", "--porcelain"])).toBe("");

    await closeWorkspace(h.context({ workspaceId: first.id }));

    expect(existsSync(first.path)).toBe(false);
    expect(await readFile(join(second.path, "odd/tasks/from-second.md"), "utf8")).toBe(
      "# Second\n",
    );
    expect(await readFile(join(h.repo, "odd/tasks/from-first.md"), "utf8")).toBe("# First\n");
  });

  it("collectWorkState does not misreport shared ODD docs as not backed up", async () => {
    await ignoreOddRepo("*.log\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await writeFile(join(workspace.path, "local.log"), "log\n");
    const state = await collectWorkState(defaultGitOps, workspace.path, workspace.baseRevision);
    expect(state.notBackedUp).toContain("local.log");
    expect(state.notBackedUp.some((path) => path === "odd" || path.startsWith("odd/"))).toBe(false);
  });

  it("F4: a user odd/tasks symlink to somewhere else stays a reportable ignored path", async () => {
    await ignoreOddRepo("*.log\n");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    const elsewhere = join(h.root, "elsewhere-tasks");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "user.md"), "# User notes\n");
    await rm(join(workspace.path, "odd", "tasks"), { recursive: true, force: true });
    await symlink(elsewhere, join(workspace.path, "odd", "tasks"));
    const state = await collectWorkState(defaultGitOps, workspace.path, workspace.baseRevision);
    expect(state.notBackedUp.some((path) => path.startsWith("odd/tasks"))).toBe(true);
  });

  it("versioned odd: ignored local ODD files are still reported as not backed up", async () => {
    await writeFileAt(h.repo, "odd/tasks/versioned.md", "# Versioned\n");
    await writeFileAt(h.repo, ".gitignore", "odd/tasks/local.md\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "versioned odd");
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await writeFile(join(workspace.path, "odd/tasks/local.md"), "# Local\n");
    const state = await collectWorkState(defaultGitOps, workspace.path, workspace.baseRevision);
    expect(state.notBackedUp).toContain("odd/tasks/local.md");
  });
});

describe("shared odd: stack-verifier fixes (A1-A3)", () => {
  it("A1: committed !/odd/ negation overrides the local exclude: fails closed, rolls back, stages nothing", async () => {
    await writeFileAt(h.repo, ".gitignore", "!/odd/\n");
    await writeFileAt(h.repo, "README.md", "hi\n");
    await commitAll(h.repo, "negate odd");
    const ws = join(h.root, "ws-negated");
    await createWorktree({
      repoPath: h.repo,
      path: ws,
      branch: "ws-negated",
      startPoint: "HEAD",
    });

    await expect(
      ensureSharedOdd({ primaryPath: h.repo, workspacePath: ws }),
    ).rejects.toBeInstanceOf(LifecycleError);

    // The symlink/dir created by this call (and its exclude append) are rolled back.
    expect(existsSync(join(ws, "odd"))).toBe(false);
    const exclude = await readFile(await infoExcludePath(ws), "utf8").catch(() => "");
    expect(countLine(exclude, "/odd/")).toBe(0);
    expect(countLine(exclude, "# pi-workspaces: shared odd")).toBe(0);
    // .gitignore is never edited, and nothing can be staged from the failed setup.
    expect(await readFile(join(h.repo, ".gitignore"), "utf8")).toBe("!/odd/\n");
    await git(ws, ["add", "-A"]);
    expect((await git(ws, ["ls-files", "--", "odd"])).trim()).toBe("");
    expect((await git(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    expect(await git(ws, ["status", "--porcelain"])).not.toContain("odd");
  });

  it("A2: bash write targets for existing and new shared odd/tasks files resolve to the addressed worktree", async () => {
    await ignoreOddRepo();
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await writeFile(join(h.repo, "odd/tasks/existing.md"), "# Existing\n");
    const wsReal = await realpath(workspace.path);
    for (const name of ["existing.md", "new.md"]) {
      expect(bashWriteTargets(`printf text >> odd/tasks/${name}`, workspace.path)).toEqual([
        join(wsReal, "odd/tasks", name),
      ]);
    }
  });

  it("A3: collectWorkState reports worktree-only odd/local-notes.txt but not the shared odd/tasks", async () => {
    await ignoreOddRepo();
    const workspace = await createRootWorkspace(h.context({ name: "Manual Work" }));
    await writeFile(join(workspace.path, "odd/local-notes.txt"), "notes\n");
    const state = await collectWorkState(defaultGitOps, workspace.path, workspace.baseRevision);
    expect(state.notBackedUp).toContain("odd/local-notes.txt");
    expect(state.notBackedUp).not.toContain("odd/tasks");
    expect(state.notBackedUp.some((path) => path.startsWith("odd/tasks/"))).toBe(false);
  });
});

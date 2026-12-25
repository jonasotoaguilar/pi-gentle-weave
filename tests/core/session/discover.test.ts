import { readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeWorkspace } from "../../../lib/lifecycle/index.ts";
import type { Registry } from "../../../lib/registry/index.ts";
import { discoverProjectSessions } from "../../../lib/session/index.ts";
import {
  type SessionFixture,
  sessionHeader,
  sessionInfo,
  sessionMessage,
  setupSession,
  writeSessionFile,
} from "./helpers.ts";

let fixture: SessionFixture;

beforeEach(async () => {
  fixture = await setupSession();
});

afterEach(async () => {
  await fixture.cleanup();
});

function sessionDir(): string {
  return join(fixture.root, "sessions");
}

/** Pi's on-disk group name for a recorded cwd (`--<path>--` with separators folded to `-`). */
function sessionGroup(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

async function discover(registry: Registry = fixture.registry) {
  return discoverProjectSessions({
    sessionDir: sessionDir(),
    repoPath: fixture.repo,
    registry,
  });
}

async function snapshotFiles(files: readonly string[]): Promise<Buffer[]> {
  return Promise.all(files.map((file) => readFile(file)));
}

describe("discoverProjectSessions", () => {
  it("imports a session recorded inside a managed workspace and binds its association", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const file = await writeSessionFile(
      join(sessionDir(), sessionGroup(workspace.path), "2024-12-03_a.jsonl"),
      [
        sessionHeader({
          id: "sess-workspace",
          cwd: workspace.path,
          timestamp: "2024-12-03T14:00:00.000Z",
        }),
        sessionInfo({ timestamp: "2024-12-03T14:01:00.000Z", name: "Auth refactor" }),
        sessionMessage({ timestamp: "2024-12-03T14:05:00.000Z" }),
      ],
    );
    const before = await snapshotFiles([file]);

    const result = await discover();

    expect(result.sessions).toHaveLength(1);
    const discovered = result.sessions[0];
    expect(discovered?.id).toBe("sess-workspace");
    expect(discovered?.cwd).toBe(workspace.path);
    expect(discovered?.name).toBe("Auth refactor");
    expect(discovered?.classification).toBe("workspace");
    expect(discovered?.workspaceId).toBe(workspace.id);
    expect(discovered?.createdAt).toBe(Date.parse("2024-12-03T14:00:00.000Z"));
    expect(discovered?.lastActivityAt).toBe(Date.parse("2024-12-03T14:05:00.000Z"));

    expect(result.importReport.added).toHaveLength(1);
    expect(result.importReport.skipped).toHaveLength(0);
    expect(result.importReport.collided).toHaveLength(0);
    expect(fixture.registry.sessions.get("sess-workspace")?.file).toBe(file);
    expect(fixture.registry.sessions.get("sess-workspace")?.name).toBe("Auth refactor");
    expect(fixture.registry.associations.currentWorkspaceForSession("sess-workspace")).toBe(
      workspace.id,
    );
    expect(fixture.registry.associations.listForWorkspace(workspace.id)[0]?.cwd).toBe(
      workspace.path,
    );

    // The session file is never modified.
    expect((await snapshotFiles([file]))[0]?.equals(before[0] ?? Buffer.alloc(0))).toBe(true);
  });

  it("imports a session from the group of a symlink alias of a managed workspace", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const alias = join(fixture.root, "aliasws");
    await symlink(workspace.path, alias, "dir");
    await writeSessionFile(join(sessionDir(), sessionGroup(alias), "alias.jsonl"), [
      sessionHeader({
        id: "sess-alias",
        cwd: alias,
        timestamp: "2024-12-03T17:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T17:01:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.sessions.map((session) => session.id)).toEqual(["sess-alias"]);
    expect(result.sessions[0]?.classification).toBe("workspace");
    expect(result.sessions[0]?.workspaceId).toBe(workspace.id);
    expect(result.importReport.added.map((entry) => entry.sessionId)).toEqual(["sess-alias"]);
  });

  it("does not read session groups that belong to another project", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const foreign = join(fixture.root, "elsewhere");
    await writeSessionFile(join(sessionDir(), sessionGroup(foreign), "foreign.jsonl"), [
      sessionHeader({
        id: "sess-foreign-group",
        cwd: foreign,
        timestamp: "2024-12-03T17:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T17:01:00.000Z" }),
    ]);
    await writeSessionFile(join(sessionDir(), sessionGroup(foreign), "notes.jsonl"), [
      JSON.stringify({ type: "note", text: "not a session" }),
    ]);
    await writeSessionFile(join(sessionDir(), sessionGroup(workspace.path), "relevant.jsonl"), [
      sessionHeader({
        id: "sess-relevant",
        cwd: workspace.path,
        timestamp: "2024-12-03T17:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T17:01:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.sessions.map((session) => session.id)).toEqual(["sess-relevant"]);
    expect(result.importReport.added.map((entry) => entry.sessionId)).toEqual(["sess-relevant"]);
    expect(result.importReport.skipped).toEqual([]);
    expect(fixture.registry.sessions.get("sess-foreign-group")).toBeNull();
  });

  it("discovers a session recorded in a subdirectory group of a workspace", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const subdir = join(workspace.path, "src", "deep");
    await writeSessionFile(join(sessionDir(), sessionGroup(subdir), "sub.jsonl"), [
      sessionHeader({ id: "sess-subdir", cwd: subdir, timestamp: "2024-12-03T17:00:00.000Z" }),
      sessionMessage({ timestamp: "2024-12-03T17:01:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.sessions.map((session) => session.id)).toEqual(["sess-subdir"]);
    expect(result.sessions[0]?.classification).toBe("workspace");
    expect(result.sessions[0]?.workspaceId).toBe(workspace.id);
    expect(result.importReport.added).toHaveLength(1);
  });

  it("imports a session recorded in the primary checkout without binding a workspace", async () => {
    await writeSessionFile(join(sessionDir(), "2024-12-03_b.jsonl"), [
      sessionHeader({
        id: "sess-primary",
        cwd: fixture.repo,
        timestamp: "2024-12-03T15:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T15:02:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.sessions[0]?.classification).toBe("primary");
    expect(result.sessions[0]?.workspaceId).toBeNull();
    expect(result.importReport.added).toHaveLength(1);
    expect(fixture.registry.sessions.get("sess-primary")).not.toBeNull();
    expect(fixture.registry.associations.currentWorkspaceForSession("sess-primary")).toBeNull();
  });

  it("classifies a session of a removed workspace as a missing workspace and keeps the association", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await removeWorkspace({
      workspaceId: workspace.id,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });
    await writeSessionFile(join(sessionDir(), "2024-12-03_c.jsonl"), [
      sessionHeader({
        id: "sess-archived",
        cwd: workspace.path,
        timestamp: "2024-12-03T16:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T16:01:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.sessions[0]?.classification).toBe("missing-workspace");
    expect(result.sessions[0]?.workspaceId).toBe(workspace.id);
    expect(fixture.registry.associations.currentWorkspaceForSession("sess-archived")).toBe(
      workspace.id,
    );
  });

  it("skips a session recorded outside the project with a reason", async () => {
    const foreign = join(fixture.root, "elsewhere");
    await writeSessionFile(join(sessionDir(), "2024-12-03_d.jsonl"), [
      sessionHeader({ id: "sess-foreign", cwd: foreign, timestamp: "2024-12-03T17:00:00.000Z" }),
      sessionMessage({ timestamp: "2024-12-03T17:01:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.sessions[0]?.classification).toBe("foreign");
    expect(result.importReport.added).toHaveLength(0);
    expect(result.importReport.skipped).toHaveLength(1);
    expect(result.importReport.skipped[0]?.reason).toContain(foreign);
    expect(fixture.registry.sessions.get("sess-foreign")).toBeNull();
  });

  it("tolerates files that are not Pi sessions", async () => {
    await writeSessionFile(join(sessionDir(), "notes.jsonl"), [
      JSON.stringify({ type: "note", text: "not a session" }),
    ]);
    await writeSessionFile(join(sessionDir(), "broken.jsonl"), ['{"type":"session","id":']);
    await writeSessionFile(join(sessionDir(), "readme.md"), ["# sessions"]);

    const result = await discover();

    expect(result.sessions).toHaveLength(0);
    expect(result.importReport.added).toHaveLength(0);
    expect(result.importReport.skipped).toHaveLength(3);
    expect(result.importReport.skipped.map((entry) => entry.reason).join("\n")).toContain(
      "not a Pi session header",
    );
    expect(fixture.registry.sessions.list()).toHaveLength(0);
  });

  it("reads a mid-file rename and the tail timestamp of a large session file", async () => {
    const filler: string[] = [];
    for (let index = 0; index < 400; index += 1) {
      filler.push(
        sessionMessage({
          timestamp: `2024-12-03T14:${String(index % 60).padStart(2, "0")}:00.000Z`,
          text: `filler ${index} ${"x".repeat(200)}`,
        }),
      );
    }
    const middle = await writeSessionFile(join(sessionDir(), "large-middle.jsonl"), [
      sessionHeader({ id: "sess-large", cwd: fixture.repo, timestamp: "2024-12-03T13:00:00.000Z" }),
      ...filler,
      sessionInfo({ timestamp: "2024-12-03T14:30:00.000Z", name: "Only in the middle" }),
      ...filler,
      sessionMessage({ timestamp: "2024-12-03T14:59:00.000Z" }),
    ]);
    const tail = await writeSessionFile(join(sessionDir(), "large-tail.jsonl"), [
      sessionHeader({ id: "sess-tail", cwd: fixture.repo, timestamp: "2024-12-03T12:00:00.000Z" }),
      ...filler,
      ...filler,
      sessionInfo({ timestamp: "2024-12-03T14:58:00.000Z", name: "In the tail" }),
      sessionMessage({ timestamp: "2024-12-03T14:59:30.000Z" }),
    ]);
    const before = await snapshotFiles([middle, tail]);

    const result = await discover();

    const byId = new Map(result.sessions.map((session) => [session.id, session]));
    // The whole file is scanned: a rename between the head and tail windows is found too.
    expect(byId.get("sess-large")?.name).toBe("Only in the middle");
    expect(byId.get("sess-large")?.lastActivityAt).toBe(Date.parse("2024-12-03T14:59:00.000Z"));
    expect(byId.get("sess-tail")?.name).toBe("In the tail");
    expect(byId.get("sess-tail")?.lastActivityAt).toBe(Date.parse("2024-12-03T14:59:30.000Z"));
    expect(result.importReport.added).toHaveLength(2);
    expect((await snapshotFiles([middle, tail]))[1]?.equals(before[1] ?? Buffer.alloc(0))).toBe(
      true,
    );
  });

  it("leaves a known session record and its order untouched when nothing changed", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    fixture.registry.sessions.upsert({
      id: "sess-keep",
      repositoryId: fixture.repository.id,
      file: "/old/location.jsonl",
      name: "Existing name",
      createdAt: 1_000,
    });
    fixture.registry.sessions.upsert({
      id: "sess-later",
      repositoryId: fixture.repository.id,
      file: "/old/later.jsonl",
      name: "Later",
      createdAt: 2_000,
    });
    const orderBefore = fixture.registry.sessions.list().map((session) => session.id);
    const file = await writeSessionFile(join(sessionDir(), "2024-12-03_e.jsonl"), [
      sessionHeader({
        id: "sess-keep",
        cwd: workspace.path,
        timestamp: "2024-12-04T10:00:00.000Z",
      }),
      sessionInfo({ timestamp: "2024-12-04T10:01:00.000Z", name: "Discovered name" }),
      sessionMessage({ timestamp: "2024-12-04T10:02:00.000Z" }),
    ]);
    const before = await snapshotFiles([file]);

    const result = await discover();

    expect(result.importReport.collided).toHaveLength(0);
    expect(result.importReport.added).toHaveLength(0);
    const stored = fixture.registry.sessions.get("sess-keep");
    expect(stored?.name).toBe("Existing name");
    expect(stored?.file).toBe("/old/location.jsonl");
    expect(stored?.createdAt).toBe(1_000);
    expect(fixture.registry.sessions.list().map((session) => session.id)).toEqual(orderBefore);
    expect(fixture.registry.associations.listForSession("sess-keep")).toHaveLength(0);
    expect((await snapshotFiles([file]))[0]?.equals(before[0] ?? Buffer.alloc(0))).toBe(true);
  });

  it("imports a session id found twice only once", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const first = await writeSessionFile(join(sessionDir(), "2024-12-03_dup1.jsonl"), [
      sessionHeader({
        id: "sess-dup",
        cwd: workspace.path,
        timestamp: "2024-12-03T19:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T19:01:00.000Z" }),
    ]);
    await writeSessionFile(join(sessionDir(), "2024-12-03_dup2.jsonl"), [
      sessionHeader({
        id: "sess-dup",
        cwd: workspace.path,
        timestamp: "2024-12-03T19:02:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T19:03:00.000Z" }),
    ]);

    const result = await discover();

    expect(result.importReport.added).toHaveLength(1);
    expect(result.importReport.collided).toHaveLength(1);
    expect(result.importReport.collided[0]?.sessionId).toBe("sess-dup");
    expect(fixture.registry.sessions.get("sess-dup")?.file).toBe(first);
    expect(fixture.registry.associations.listForSession("sess-dup")).toHaveLength(1);
  });

  it("rolls the whole import back when a registry write fails", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const files = [];
    for (const suffix of ["a", "b", "c"]) {
      files.push(
        await writeSessionFile(join(sessionDir(), `2024-12-03_${suffix}.jsonl`), [
          sessionHeader({
            id: `sess-${suffix}`,
            cwd: workspace.path,
            timestamp: "2024-12-03T18:00:00.000Z",
          }),
          sessionMessage({ timestamp: "2024-12-03T18:01:00.000Z" }),
        ]),
      );
    }
    const before = await snapshotFiles(files);
    let calls = 0;
    const failing: Registry = {
      ...fixture.registry,
      sessions: {
        ...fixture.registry.sessions,
        upsert(input) {
          calls += 1;
          if (calls === 2) throw new Error("injected import failure");
          return fixture.registry.sessions.upsert(input);
        },
      },
    };

    await expect(discover(failing)).rejects.toThrow("injected import failure");

    expect(fixture.registry.sessions.list()).toHaveLength(0);
    expect(fixture.registry.associations.listForWorkspace(workspace.id)).toHaveLength(0);
    expect(fixture.registry.journal.list()).toHaveLength(0);
    expect((await snapshotFiles(files)).map((buffer) => buffer.length)).toEqual(
      before.map((buffer) => buffer.length),
    );
    expect((await snapshotFiles(files))[2]?.equals(before[2] ?? Buffer.alloc(0))).toBe(true);
  });

  it("skips header-only and notice-only sessions as never started", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await writeSessionFile(join(sessionDir(), "empty.jsonl"), [
      sessionHeader({ id: "sess-empty", cwd: fixture.repo, timestamp: "2024-12-03T14:00:00.000Z" }),
    ]);
    await writeSessionFile(join(sessionDir(), "notice.jsonl"), [
      sessionHeader({
        id: "sess-notice",
        cwd: workspace.path,
        timestamp: "2024-12-03T14:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T14:01:00.000Z", text: "pi-workspaces: bound" }),
    ]);
    await writeSessionFile(join(sessionDir(), "started.jsonl"), [
      sessionHeader({
        id: "sess-started",
        cwd: fixture.repo,
        timestamp: "2024-12-03T14:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T14:02:00.000Z", text: "real question" }),
    ]);

    const result = await discover();

    expect(result.sessions.map((session) => session.id)).toEqual(["sess-started"]);
    expect(result.importReport.added.map((entry) => entry.sessionId)).toEqual(["sess-started"]);
    const skipped = result.importReport.skipped.map((entry) => entry.sessionId).sort();
    expect(skipped).toEqual(["sess-empty", "sess-notice"]);
    expect(result.importReport.skipped.map((entry) => entry.reason).join("\n")).toContain(
      "never started",
    );
    expect(fixture.registry.sessions.get("sess-empty")).toBeNull();
    expect(fixture.registry.sessions.get("sess-notice")).toBeNull();
  });

  it("persists the session's real last activity instead of the import time", async () => {
    await writeSessionFile(join(sessionDir(), "activity.jsonl"), [
      sessionHeader({
        id: "sess-active",
        cwd: fixture.repo,
        timestamp: "2024-12-03T14:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T14:05:00.000Z" }),
    ]);

    await discover();

    expect(fixture.registry.sessions.get("sess-active")?.lastActivityAt).toBe(
      Date.parse("2024-12-03T14:05:00.000Z"),
    );
  });

  it("prunes an existing registry row whose session never started", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const file = await writeSessionFile(join(sessionDir(), "junk.jsonl"), [
      sessionHeader({
        id: "sess-junk",
        cwd: workspace.path,
        timestamp: "2024-12-03T14:00:00.000Z",
      }),
    ]);
    fixture.registry.sessions.upsert({
      id: "sess-junk",
      repositoryId: fixture.repository.id,
      file,
      name: null,
    });
    fixture.registry.associations.append({
      sessionId: "sess-junk",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });

    await discover();

    expect(fixture.registry.sessions.get("sess-junk")).toBeNull();
    expect(fixture.registry.associations.listForSession("sess-junk")).toHaveLength(0);
  });

  it("refreshes activity and file of an existing named session without duplicating its association", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    fixture.registry.sessions.upsert({
      id: "sess-known",
      repositoryId: fixture.repository.id,
      file: "/old/location.jsonl",
      name: "Existing name",
      createdAt: 1_000,
      lastActivityAt: 500,
    });
    fixture.registry.associations.append({
      sessionId: "sess-known",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    const file = await writeSessionFile(join(sessionDir(), "known.jsonl"), [
      sessionHeader({
        id: "sess-known",
        cwd: workspace.path,
        timestamp: "2024-12-04T10:00:00.000Z",
      }),
      sessionInfo({ timestamp: "2024-12-04T10:01:00.000Z", name: "Discovered name" }),
      sessionMessage({ timestamp: "2024-12-04T10:02:00.000Z" }),
    ]);

    const result = await discover();

    const stored = fixture.registry.sessions.get("sess-known");
    expect(stored?.name).toBe("Existing name");
    expect(stored?.file).toBe(file);
    expect(stored?.createdAt).toBe(1_000);
    expect(stored?.lastActivityAt).toBe(Date.parse("2024-12-04T10:02:00.000Z"));
    expect(fixture.registry.associations.listForSession("sess-known")).toHaveLength(1);
    expect(result.importReport.added).toHaveLength(0);
  });
});

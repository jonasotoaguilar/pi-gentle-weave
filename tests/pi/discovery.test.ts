import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { diagnosticsLines } from "../../lib/manager.ts";
import {
  type SessionFixture,
  sessionHeader,
  sessionInfo,
  sessionMessage,
  setupSession,
  writeSessionFile,
} from "../core/session/helpers.ts";
import { createFakeContext, createFakePi, type FakePi } from "./fake.ts";

/** The diagnostics report `/workspace-status` prints. */
async function diagnostics(extension: InstalledExtension): Promise<string> {
  const state = extension.state();
  if (state === null) throw new Error("the extension did not bootstrap");
  return diagnosticsLines(state).join("\n");
}

let fixture: SessionFixture;
let installed: InstalledExtension | null = null;
let previousSessionDir: string | undefined;

beforeEach(async () => {
  fixture = await setupSession();
  // The runtime resolves the session directory from Pi's own surfaces; keep the ambient
  // environment out of the decision so the test's temporary directory is the only candidate.
  previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
});

afterEach(async () => {
  if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
  else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: ReturnType<typeof createFakeContext>;
}

interface StartOptions {
  settings?: unknown;
  /** The current session's JSONL file; Pi's supported way to locate session storage. */
  sessionFile?: string | null;
}

async function start(options: StartOptions = {}): Promise<Started> {
  const pi = createFakePi({ settings: options.settings ?? {} });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({
    cwd: fixture.repo,
    recordedCwd: fixture.repo,
    sessionFile: options.sessionFile ?? null,
  });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { extension: installed, pi, ctx };
}

function transcript(ctx: ReturnType<typeof createFakeContext>): string {
  return ctx.notifications.map((notice) => notice.message).join("\n");
}

function discoveryNotices(ctx: ReturnType<typeof createFakeContext>): string[] {
  return ctx.notifications
    .map((notice) => notice.message)
    .filter((message) => message.includes("session discovery"));
}

function sessionDir(): string {
  return join(fixture.root, "sessions");
}

/** Pi's group directory for the primary checkout: `--<path>--` with separators folded to `-`. */
function groupDir(): string {
  const inner = fixture.repo.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return join(sessionDir(), `--${inner}--`);
}

describe("startup session discovery", () => {
  it("imports the project's sessions once and notices only when something changed", async () => {
    const live = await writeSessionFile(join(groupDir(), "2024-12-03_live.jsonl"), [
      sessionHeader({ id: "session-1", cwd: fixture.repo, timestamp: "2024-12-03T10:00:00.000Z" }),
      sessionMessage({ timestamp: "2024-12-03T10:01:00.000Z" }),
    ]);
    const other = await writeSessionFile(join(groupDir(), "2024-12-03_other.jsonl"), [
      sessionHeader({
        id: "sess-imported",
        cwd: fixture.repo,
        timestamp: "2024-12-03T11:00:00.000Z",
      }),
      sessionInfo({ timestamp: "2024-12-03T11:01:00.000Z", name: "Earlier work" }),
    ]);
    const before = await readFile(other);

    const { extension, pi, ctx } = await start({ sessionFile: live });

    expect(transcript(ctx)).toContain("session discovery imported 1 session(s), skipped 0");
    expect(fixture.registry.sessions.get("sess-imported")?.name).toBe("Earlier work");
    // Discovery never creates a workspace and never modifies a session file.
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect((await readFile(other)).equals(before)).toBe(true);

    const state = extension.state();
    expect(state?.discovery.sessionDir).toBe(sessionDir());
    expect(state?.discovery.source).toBe("session-file");
    expect(state?.discovery.imported).toBe(1);
    expect(state?.discovery.skipped).toBe(0);
    expect(state?.discovery.unavailable).toBeNull();

    // A clean import is told once at startup; the status report only speaks up when it failed.
    expect(await diagnostics(extension)).not.toContain("session import");

    // A second identical start finds only already-registered sessions: no notice at all.
    ctx.notifications.length = 0;
    await pi.fire("session_start", { type: "session_start", reason: "reload" }, ctx);
    expect(discoveryNotices(ctx)).toEqual([]);
    expect(
      fixture.registry.sessions.list().filter((session) => session.id === "sess-imported"),
    ).toHaveLength(1);
  });

  it("reports imported and skipped sessions in one coalesced notice with the reasons", async () => {
    await writeSessionFile(join(groupDir(), "2024-12-03_foreign.jsonl"), [
      sessionHeader({
        id: "sess-foreign",
        cwd: join(fixture.root, "elsewhere"),
        timestamp: "2024-12-03T12:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T12:01:00.000Z" }),
    ]);

    const { pi, ctx } = await start({ settings: { sessionDir: sessionDir() } });

    expect(discoveryNotices(ctx)).toHaveLength(1);
    const notice = transcript(ctx);
    expect(notice).toContain("imported 0 session(s), skipped 1");
    expect(notice).toContain("outside this project");
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(fixture.registry.sessions.get("sess-foreign")).toBeNull();

    // The same skipped file is not re-announced on every start.
    ctx.notifications.length = 0;
    await pi.fire("session_start", { type: "session_start", reason: "reload" }, ctx);
    expect(discoveryNotices(ctx)).toEqual([]);
  });

  it("derives the session directory from the supported settings surface", async () => {
    await writeSessionFile(join(sessionDir(), "2024-12-03_flat.jsonl"), [
      sessionHeader({
        id: "sess-flat",
        cwd: fixture.repo,
        timestamp: "2024-12-03T13:00:00.000Z",
      }),
      sessionMessage({ timestamp: "2024-12-03T13:01:00.000Z" }),
    ]);

    const { extension } = await start({ settings: { sessionDir: sessionDir() } });

    expect(extension.state()?.discovery.source).toBe("settings");
    expect(extension.state()?.discovery.imported).toBe(1);
  });

  it("degrades to a quiet skip when the session directory is missing", async () => {
    const { extension, ctx } = await start({
      settings: { sessionDir: join(fixture.root, "missing-sessions") },
    });

    expect(discoveryNotices(ctx)).toEqual([]);
    expect(extension.state()?.binding.kind).toBe("primary");
    expect(extension.state()?.discovery.imported).toBe(0);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
  });

  it("degrades to a quiet skip when the session directory cannot be read", async () => {
    const notADirectory = join(fixture.root, "sessions-file");
    await writeFile(notADirectory, "not a directory\n");

    const { extension, ctx } = await start({ settings: { sessionDir: notADirectory } });

    expect(discoveryNotices(ctx)).toEqual([]);
    expect(extension.state()?.discovery.unavailable).toContain("could not be read");
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
  });

  it("skips silently when the session directory cannot be determined and reports it in diagnostics", async () => {
    const { extension, ctx } = await start();

    expect(discoveryNotices(ctx)).toEqual([]);
    expect(extension.state()?.discovery.unavailable).toContain("could not be determined");
    // No session was imported and starting is not a conversation: no row exists until a turn.
    expect(fixture.registry.sessions.list().map((session) => session.id)).toEqual([]);

    expect(await diagnostics(extension)).toContain("session import: unavailable (");
  });
});

import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveWorkspace, createRootWorkspace } from "../../src/core/lifecycle/index.ts";
import { getLease } from "../../src/core/registry/index.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import { type InstalledExtension, install } from "../../src/pi/extension.ts";
import { resumeConversation, startConversationInWorkspace } from "../../src/pi/routing.ts";
import type { RuntimeState } from "../../src/pi/runtime.ts";
import { createManagerActions } from "../../src/pi/tui/index.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let sessionRoot: string;
let savedSessionDirEnv: string | undefined;
let target: WorkspaceRecord;
let origin: WorkspaceRecord;

beforeEach(async () => {
  fixture = await setupLifecycle();
  sessionRoot = join(fixture.root, "sessions");
  await mkdir(sessionRoot, { recursive: true });
  savedSessionDirEnv = process.env[SESSION_DIR_ENV];
  process.env[SESSION_DIR_ENV] = sessionRoot;
  origin = await createRootWorkspace({ ...fixture.context(), name: "origin-work" });
  target = await createRootWorkspace({ ...fixture.context(), name: "target-work" });
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  if (savedSessionDirEnv === undefined) delete process.env[SESSION_DIR_ENV];
  else process.env[SESSION_DIR_ENV] = savedSessionDirEnv;
  await fixture.cleanup();
});

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: FakeContext;
  state: RuntimeState;
}

async function startSession(): Promise<Started> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({
    cwd: origin.path,
    recordedCwd: origin.path,
    host: pi,
    sessionFile: join(sessionRoot, "parent-session.jsonl"),
  });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  const state = installed.state();
  if (state === null) throw new Error("the extension did not bootstrap");
  return { extension: installed, pi, ctx, state };
}

describe("starting a conversation in a managed workspace", () => {
  it("takes the target lease, writes the routed file, records the association and switches", async () => {
    const { ctx, state } = await startSession();

    const outcome = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: target.id,
    });

    expect(outcome.ok, outcome.message).toBe(true);
    const switched = ctx.switches.at(-1);
    expect(switched?.file).not.toBe(join(sessionRoot, "parent-session.jsonl"));
    expect(existsSync(switched?.file ?? "")).toBe(true);

    const header = JSON.parse(
      readFileSync(switched?.file ?? "", "utf8").split("\n")[0] ?? "{}",
    ) as { cwd: string; parentSession?: string };
    expect(header.cwd).toBe(target.path);
    expect(header.parentSession).toBe(join(sessionRoot, "parent-session.jsonl"));

    // The conversation is recorded against the target workspace before the switch happens.
    const associated = fixture.registry.associations.listForWorkspace(target.id);
    expect(associated.some((row) => row.cwd === target.path)).toBe(true);
  });

  it("refuses an unknown workspace and an archived one, switching nothing", async () => {
    const { ctx, state } = await startSession();

    const unknown = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: "no-such-workspace",
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.message).toContain("unknown");

    const archived = await archiveWorkspace({
      registry: fixture.registry,
      config: state.config,
      lockDir: fixture.stateDir,
      workspaceId: target.id,
      reason: "test",
    });
    expect(archived.lifecycle).toBe("archived");
    const refused = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: target.id,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("restore it");
    expect(ctx.switches).toEqual([]);
  });

  it("releases the target lease when the switch is cancelled", async () => {
    const { ctx, state } = await startSession();
    ctx.answers.switchCancelled = true;

    const outcome = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("cancelled");
    expect(getLease(target.id, { dbPath: fixture.registry.dbPath })).toBeNull();
  });
});

describe("resuming a conversation from the panel", () => {
  it("switches to the recorded session file, and reports a cancelled switch", async () => {
    const { ctx } = await startSession();
    const file = join(sessionRoot, "recorded.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "session-old", timestamp: "2026-01-01T00:00:00.000Z", cwd: target.path })}\n`,
    );

    const resumed = await resumeConversation({ ctx, sessionFile: file, label: "old work" });
    expect(resumed.ok).toBe(true);
    expect(ctx.switches.at(-1)?.file).toBe(file);

    ctx.answers.switchCancelled = true;
    const cancelled = await resumeConversation({ ctx, sessionFile: file, label: "old work" });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.message).toContain("cancelled");
  });
});

describe("panel actions hand the switch to the command", () => {
  it("resumeSession and newConversation only record the request while the overlay is open", async () => {
    const { state } = await startSession();
    const requests: string[] = [];
    const actions = createManagerActions(state, {
      resume: (file, label) => {
        requests.push(`resume:${file}:${label}`);
      },
      startConversation: (workspaceId, displayName) => {
        requests.push(`new:${workspaceId}:${displayName}`);
      },
    });
    const session = fixture.registry.sessions.upsert({
      id: "session-old",
      repositoryId: target.repositoryId,
      file: join(sessionRoot, "old.jsonl"),
      name: "old work",
      meaningful: true,
    });

    const resumed = await actions.resumeSession(session.id);
    const started = await actions.newConversation(target.id);

    expect(resumed.ok, resumed.message).toBe(true);
    expect(started.ok, started.message).toBe(true);
    expect(requests).toEqual([
      `resume:${join(sessionRoot, "old.jsonl")}:old work`,
      `new:${target.id}:target-work`,
    ]);
  });
});

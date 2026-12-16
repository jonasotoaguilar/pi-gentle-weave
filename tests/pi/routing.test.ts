import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let sessionRoot: string;
let savedSessionDirEnv: string | undefined;

beforeEach(async () => {
  fixture = await setupLifecycle();
  sessionRoot = join(fixture.root, "sessions");
  savedSessionDirEnv = process.env[SESSION_DIR_ENV];
  delete process.env[SESSION_DIR_ENV];
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  if (savedSessionDirEnv !== undefined) process.env[SESSION_DIR_ENV] = savedSessionDirEnv;
  await fixture.cleanup();
});

/** Pi's own directory name for one working directory (`--<cwd>--`). */
function projectGroup(path: string): string {
  return `--${path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** Session file Pi reports for a session started in the primary checkout (default layout). */
function primarySessionFile(): string {
  return join(sessionRoot, projectGroup(fixture.repo), "2026-01-01T00-00-00-000Z_session-1.jsonl");
}

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: FakeContext;
}

/** Start a session exactly as Pi does, with the extension installed. */
async function startSession(
  settings: unknown = {},
  sessionFile: string | null = primarySessionFile(),
): Promise<Started> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({
    cwd: fixture.repo,
    recordedCwd: fixture.repo,
    host: pi,
    sessionFile,
  });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { extension: installed, pi, ctx };
}

describe("prompts in the primary checkout", () => {
  it("creates no workspace, does not switch and runs the prompt in place", async () => {
    const { extension, pi, ctx } = await startSession();

    const outcome = await pi.submit("fix the failing test", ctx);
    await pi.settle();

    expect(outcome.handled).toBe(false);
    expect(extension.state()?.binding.kind).toBe("primary");
    expect(pi.agentRuns).toEqual([{ text: "fix the failing test", cwd: fixture.repo }]);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
    expect(pi.userMessages).toHaveLength(0);
  });

  it("does not hold a second prompt either", async () => {
    const { pi, ctx } = await startSession();

    const first = await pi.submit("first prompt", ctx);
    const second = await pi.submit("second prompt", ctx);
    await pi.settle();

    expect(first.handled).toBe(false);
    expect(second.handled).toBe(false);
    expect(pi.agentRuns.map((run) => run.text)).toEqual(["first prompt", "second prompt"]);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
  });

  it("never holds a slash command", async () => {
    const { pi, ctx } = await startSession();

    const outcome = await pi.submit("/workspace", ctx);

    expect(outcome.handled).toBe(true);
    expect(pi.userMessages).toHaveLength(0);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
  });

  it("routes nothing in a session that already starts inside a managed workspace", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const pi = createFakePi({});
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({
      cwd: workspace.path,
      recordedCwd: workspace.path,
      host: pi,
      sessionFile: join(
        sessionRoot,
        projectGroup(workspace.path),
        "2026-01-01T00-00-00-000Z_s1.jsonl",
      ),
    });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const outcome = await pi.submit("work inside the workspace", ctx);

    expect(outcome.handled).toBe(false);
    expect(pi.agentRuns).toEqual([{ text: "work inside the workspace", cwd: workspace.path }]);
    expect(fixture.registry.workspaces.list()).toHaveLength(1);
    expect(ctx.switches).toHaveLength(0);
    expect(pi.userMessages).toHaveLength(0);
  });

  it("holds nothing when the extension is disabled", async () => {
    const { pi, ctx } = await startSession({ piWorkspaces: { enabled: false } });

    const outcome = await pi.submit("unmanaged prompt", ctx);

    expect(outcome.handled).toBe(false);
    expect(pi.agentRuns).toEqual([{ text: "unmanaged prompt", cwd: fixture.repo }]);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(pi.userMessages).toHaveLength(0);
  });
});

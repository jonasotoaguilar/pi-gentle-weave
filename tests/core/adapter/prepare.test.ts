import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGentleShellAdapter } from "../../../lib/adapter/index.ts";
import { type AdapterFixture, delegate, prepareInput, setupAdapter } from "./helpers.ts";

let f: AdapterFixture;

beforeEach(async () => {
  f = await setupAdapter();
});

afterEach(async () => {
  await f.cleanup();
});

describe("gentle shell workspace preparation", () => {
  it("keeps explore on the parent workspace and creates nothing", async () => {
    const delegation = delegate(f, "explore");
    const prepared = await f.adapter.prepare(
      prepareInput(f, delegation, { readOnlyEnforced: true }),
    );

    expect(prepared.decision).toBe("parent");
    expect(prepared.policy).toBe("untouched");
    expect(prepared.workspaceId).toBe(f.parent.id);
    expect(prepared.workspaceRoot).toBeNull();
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(0);
  });

  it("gives a writer its own child workspace", async () => {
    const delegation = delegate(f, "worker");
    const prepared = await f.adapter.prepare(prepareInput(f, delegation, { write: true }));

    expect(prepared.decision).toBe("isolated");
    expect(prepared.policy).toBe("isolated_write");
    expect(prepared.workspaceRoot).not.toBeNull();
    expect(existsSync(prepared.workspaceRoot ?? "")).toBe(true);
    const record = f.registry.workspaces.get(prepared.workspaceId ?? "");
    expect(record?.kind).toBe("worker");
    expect(record?.parentWorkspaceId).toBe(f.parent.id);
    expect(f.registry.delegations.get(delegation.id)?.childWorkspaceId).toBe(prepared.workspaceId);
  });

  it("keeps a verifier untouched on the parent workspace without creating a child worktree", async () => {
    const writer = delegate(f, "worker");
    const verifier = delegate(f, "verify");
    const writerLaunch = await f.adapter.prepare(prepareInput(f, writer, { write: true }));
    const verifyLaunch = await f.adapter.prepare(
      prepareInput(f, verifier, { testSideEffects: true }),
    );

    expect(writerLaunch.decision).toBe("isolated");
    expect(verifyLaunch.decision).toBe("parent");
    expect(verifyLaunch.policy).toBe("untouched");
    expect(verifyLaunch.workspaceId).toBe(f.parent.id);
    expect(verifyLaunch.workspaceRoot).toBeNull();
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(1);
    expect(f.registry.delegations.get(verifier.id)?.childWorkspaceId).toBeNull();
  });

  it("leaves an unknown write-capable role exactly as written, even in strict mode", async () => {
    const delegation = delegate(f, "unknown");
    const prepared = await f.adapter.prepare(prepareInput(f, delegation, { write: true }));

    expect(prepared.decision).toBe("parent");
    expect(prepared.policy).toBe("untouched");
    expect(prepared.workspaceRoot).toBeNull();
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(0);
  });

  it("refuses to launch an isolated-looking writer when the tool cannot be intercepted", async () => {
    const blind = createGentleShellAdapter();
    blind.discover([{ name: "subagent_run", parameters: ["agent", "task"] }]);
    const scoped = { ...f, adapter: blind };
    const delegation = delegate(scoped, "worker");
    const prepared = await blind.prepare(prepareInput(scoped, delegation, { write: true }));

    expect(prepared.decision).toBe("blocked");
    expect(prepared.reason).toMatch(/strict mode/);
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(0);
  });
});

describe("gentle shell workspace preparation outside strict mode", () => {
  beforeEach(async () => {
    await f.cleanup();
    f = await setupAdapter({ strict: false });
  });

  it("leaves an unknown write-capable role exactly as written", async () => {
    const delegation = delegate(f, "unknown");
    const prepared = await f.adapter.prepare(prepareInput(f, delegation, { write: true }));

    expect(prepared.decision).toBe("parent");
    expect(prepared.policy).toBe("untouched");
    expect(prepared.workspaceRoot).toBeNull();
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(0);
  });
});

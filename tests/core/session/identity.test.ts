import { describe, expect, it } from "vitest";
import type { SessionIdentityApi } from "../../../src/core/session/index.ts";
import { sessionIdentity } from "../../../src/core/session/index.ts";
import { setupSession } from "./helpers.ts";

const PRIMARY_ODD = "odd/tasks/pi-workspaces.md";

interface FakeApi extends SessionIdentityApi {
  readonly titles: string[];
  title: string | null;
  accept: boolean;
}

function fakeApi(options: { title?: string | null; accept?: boolean } = {}): FakeApi {
  const api: FakeApi = {
    title: options.title ?? null,
    accept: options.accept ?? true,
    titles: [],
    async getTitle() {
      return api.title;
    },
    async setTitle(title: string) {
      api.titles.push(title);
      if (!api.accept) return false;
      api.title = title;
      return true;
    },
  };
  return api;
}

describe("sessionIdentity", () => {
  it("assigns a derived title exactly once and never again", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      const api = fakeApi();

      const first = await sessionIdentity({
        sessionId: "session-1",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(first.outcome).toBe("assigned");
      expect(first.assigned).toBe(true);
      expect(first.title).toBe("pi workspaces");
      expect(api.titles).toEqual(["pi workspaces"]);
      const stored = fixture.registry.sessions.get("session-1");
      expect(stored?.identity).toBe("assigned");
      expect(stored?.name).toBe("pi workspaces");
      expect(stored?.intendedTitle).toBeNull();

      const second = await sessionIdentity({
        sessionId: "session-1",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(second.outcome).toBe("assigned");
      expect(second.assigned).toBe(false);
      expect(api.titles).toEqual(["pi workspaces"]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves an identity already recorded for the session", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      fixture.registry.sessions.upsert({
        id: "session-2",
        repositoryId: fixture.repository.id,
        name: "Existing identity",
      });
      const api = fakeApi();

      const result = await sessionIdentity({
        sessionId: "session-2",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(result.outcome).toBe("preserved");
      expect(result.assigned).toBe(false);
      expect(result.title).toBe("Existing identity");
      expect(api.titles).toEqual([]);
      expect(fixture.registry.sessions.get("session-2")?.name).toBe("Existing identity");
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves a name the identity interface already shows", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      const api = fakeApi({ title: "Native title" });

      const result = await sessionIdentity({
        sessionId: "session-3",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(result.outcome).toBe("preserved");
      expect(result.assigned).toBe(false);
      expect(result.title).toBe("Native title");
      expect(api.titles).toEqual([]);
      expect(fixture.registry.sessions.get("session-3")?.name).toBe("Native title");
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports unavailable and leaves the session untouched without an identity interface", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });

      const result = await sessionIdentity({
        sessionId: "session-4",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: null,
      });
      expect(result.outcome).toBe("unavailable");
      expect(result.assigned).toBe(false);
      expect(result.journalId).toBeNull();
      const stored = fixture.registry.sessions.get("session-4");
      expect(stored?.identity).toBe("unavailable");
      expect(stored?.name).toBeNull();

      const api = fakeApi();
      const second = await sessionIdentity({
        sessionId: "session-4",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(second.outcome).toBe("unavailable");
      expect(api.titles).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("finishes an interrupted identity intent without deciding the title again", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      fixture.registry.sessions.upsert({
        id: "session-5",
        repositoryId: fixture.repository.id,
      });
      const intent = fixture.registry.sessions.beginIdentityIntent(
        "session-5",
        "journaled intended title",
      );
      const api = fakeApi();

      const result = await sessionIdentity({
        sessionId: "session-5",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
        oddTitle: "A different title",
      });
      expect(result.outcome).toBe("assigned");
      expect(result.assigned).toBe(true);
      expect(result.title).toBe("journaled intended title");
      expect(api.titles).toEqual(["journaled intended title"]);
      expect(result.journalId).toBe(intent.journalId);
      const entries = fixture.registry.journal.list({ scope: "session:session-5" });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.state).toBe("completed");
    } finally {
      await fixture.cleanup();
    }
  });

  it("recovers a failed assignment on the next call with the journaled title", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      const failing = fakeApi();
      failing.setTitle = async () => {
        throw new Error("identity interface unavailable");
      };

      const first = await sessionIdentity({
        sessionId: "session-6",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: failing,
        oddTitle: "Crash recovery",
      });
      expect(first.outcome).toBe("pending");
      expect(first.assigned).toBe(false);
      expect(fixture.registry.sessions.get("session-6")?.identity).toBe("pending");
      expect(fixture.registry.sessions.get("session-6")?.intendedTitle).toBe("Crash recovery");
      expect(fixture.registry.journal.listIncomplete("session:session-6")).toHaveLength(1);

      const api = fakeApi();
      const second = await sessionIdentity({
        sessionId: "session-6",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
        oddTitle: "A new title nobody journaled",
      });
      expect(second.outcome).toBe("assigned");
      expect(api.titles).toEqual(["Crash recovery"]);
      expect(fixture.registry.journal.list({ scope: "session:session-6" })).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not rename the session for a second ODD or after a workspace switch", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      const other = await fixture.addWorkspace({ displayName: "workspace-b7c1" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      const api = fakeApi();
      await sessionIdentity({
        sessionId: "session-7",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });

      fixture.registry.workspaces.setOdd(workspace.id, {
        activeOdd: "odd/tasks/cleanup.md",
      });
      const afterOddChange = await sessionIdentity({
        sessionId: "session-7",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
        oddTitle: "Cleanup",
      });
      expect(afterOddChange.outcome).toBe("assigned");
      expect(afterOddChange.assigned).toBe(false);

      const afterSwitch = await sessionIdentity({
        sessionId: "session-7",
        workspaceId: other.id,
        registry: fixture.registry,
        identityApi: api,
        oddTitle: "Something else",
      });
      expect(afterSwitch.outcome).toBe("assigned");
      expect(afterSwitch.assigned).toBe(false);
      expect(api.titles).toEqual(["pi workspaces"]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("loses a concurrent identity race safely", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      fixture.registry.workspaces.setOdd(workspace.id, {
        primaryOdd: { path: PRIMARY_ODD, aliases: [] },
      });
      const api = fakeApi({ accept: false });
      api.setTitle = async (title: string) => {
        api.titles.push(title);
        api.title = "Someone else title";
        return false;
      };

      const result = await sessionIdentity({
        sessionId: "session-8",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(result.outcome).toBe("preserved");
      expect(result.assigned).toBe(false);
      expect(result.title).toBe("Someone else title");
      expect(api.titles).toHaveLength(1);
      expect(fixture.registry.sessions.get("session-8")?.name).toBe("Someone else title");
      expect(result.reason).toContain("conditional");
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports unavailable when there is no ODD to derive a title from", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      const api = fakeApi();
      const result = await sessionIdentity({
        sessionId: "session-9",
        workspaceId: workspace.id,
        registry: fixture.registry,
        identityApi: api,
      });
      expect(result.outcome).toBe("unavailable");
      expect(api.titles).toEqual([]);
      expect(fixture.registry.sessions.get("session-9")?.name).toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });
});

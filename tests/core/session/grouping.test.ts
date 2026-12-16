import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeWorkspace } from "../../../lib/lifecycle/index.ts";
import { groupRepositorySessions } from "../../../lib/session/index.ts";
import { type SessionFixture, setupSession } from "./helpers.ts";

let fixture: SessionFixture;

beforeEach(async () => {
  fixture = await setupSession();
});

afterEach(async () => {
  await fixture.cleanup();
});

describe("groupRepositorySessions", () => {
  it("keeps closed workspace sessions under that workspace and primary only gets unassociated sessions", async () => {
    const workspace = await fixture.addWorkspace({ displayName: "odd-work" });
    fixture.associate("session-odd", workspace.id, workspace.path);
    fixture.registry.sessions.upsert({
      id: "session-primary",
      repositoryId: fixture.repository.id,
      name: "primary conversation",
    });

    await removeWorkspace({
      workspaceId: workspace.id,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });

    const groups = groupRepositorySessions(fixture.registry, fixture.repository.id);
    expect(groups.byWorkspace.get(workspace.id)?.map((session) => session.id)).toEqual([
      "session-odd",
    ]);
    expect(groups.unassociated.map((session) => session.id)).toEqual(["session-primary"]);
  });

  it("lists a session associated with two workspaces under both", async () => {
    const first = await fixture.addWorkspace({ displayName: "first" });
    const second = await fixture.addWorkspace({ displayName: "second" });
    fixture.associate("session-shared", first.id, first.path);
    fixture.registry.associations.append({
      sessionId: "session-shared",
      workspaceId: second.id,
      cwd: second.path,
    });

    const groups = groupRepositorySessions(fixture.registry, fixture.repository.id);
    expect(groups.byWorkspace.get(first.id)?.map((session) => session.id)).toEqual([
      "session-shared",
    ]);
    expect(groups.byWorkspace.get(second.id)?.map((session) => session.id)).toEqual([
      "session-shared",
    ]);
    expect(groups.unassociated).toEqual([]);
  });
});

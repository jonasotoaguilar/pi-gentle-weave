import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bindOdd, findOddOwner } from "../../../lib/session/index.ts";
import { setupSession } from "./helpers.ts";

const PRIMARY_ODD = "odd/tasks/pi-workspaces.md";
const SECOND_ODD = "odd/tasks/cleanup.md";

describe("bindOdd", () => {
  it("establishes the first confirmed ODD as primary and derives the name once", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      const result = bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
        oddTitle: "Pi Workspaces",
      });
      expect(result.action).toBe("bound-primary");
      expect(result.oddPath).toBe(PRIMARY_ODD);
      expect(result.primaryOdd).toEqual({ path: PRIMARY_ODD, aliases: [] });
      expect(result.activeOdd).toBe(PRIMARY_ODD);
      expect(result.requiresConfirmation).toBe(false);

      const stored = fixture.registry.workspaces.get(workspace.id);
      expect(stored?.primaryOdd?.path).toBe(PRIMARY_ODD);
      expect(stored?.activeOdd).toBe(PRIMARY_ODD);
      expect(stored?.displayName).toBe("pi-workspaces");
      expect(stored?.namingSource).toBe("odd");
    } finally {
      await fixture.cleanup();
    }
  });

  it("reads a legacy provisional row and names it from its ODD exactly once", async () => {
    const fixture = await setupSession();
    try {
      // A row written before provisional creation was removed: readable without error,
      // named from the ODD on its first binding, and never renamed again.
      const workspace = await fixture.addWorkspace({
        displayName: "workspace-a82f",
        namingSource: "provisional",
        lifecycle: "provisional",
      });
      expect(fixture.registry.workspaces.get(workspace.id)?.namingSource).toBe("provisional");

      bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
        oddTitle: "Pi Workspaces",
      });
      const named = fixture.registry.workspaces.get(workspace.id);
      expect(named?.displayName).toBe("pi-workspaces");
      expect(named?.namingSource).toBe("odd");

      bindOdd({
        workspaceId: workspace.id,
        oddPath: SECOND_ODD,
        event: { kind: "confirmed_edit" },
        registry: fixture.registry,
      });
      expect(fixture.registry.workspaces.get(workspace.id)?.displayName).toBe("pi-workspaces");
      expect(fixture.registry.workspaces.get(workspace.id)?.namingSource).toBe("odd");
    } finally {
      await fixture.cleanup();
    }
  });

  it("derives the name from the file name when no ODD title is known", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "selected_for_execution" },
        registry: fixture.registry,
      });
      expect(fixture.registry.workspaces.get(workspace.id)?.displayName).toBe("pi-workspaces");
    } finally {
      await fixture.cleanup();
    }
  });

  it("associates a later ODD without renaming or moving the workspace", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
        oddTitle: "Pi Workspaces",
      });
      const named = fixture.registry.workspaces.get(workspace.id);
      const result = bindOdd({
        workspaceId: workspace.id,
        oddPath: SECOND_ODD,
        event: { kind: "confirmed_edit" },
        registry: fixture.registry,
      });
      expect(result.action).toBe("associated");
      expect(result.primaryOdd?.path).toBe(PRIMARY_ODD);
      expect(result.activeOdd).toBe(SECOND_ODD);

      const stored = fixture.registry.workspaces.get(workspace.id);
      expect(stored?.primaryOdd?.path).toBe(PRIMARY_ODD);
      expect(stored?.associatedOdds.map((odd) => odd.path)).toEqual([SECOND_ODD]);
      expect(stored?.displayName).toBe(named?.displayName);
      expect(stored?.namingSource).toBe("odd");
      expect(stored?.path).toBe(named?.path);
    } finally {
      await fixture.cleanup();
    }
  });

  it("records a repeat of the primary ODD as active without duplicating it", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
      bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
      });
      const result = bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "confirmed_edit" },
        registry: fixture.registry,
      });
      expect(result.action).toBe("associated");
      expect(fixture.registry.workspaces.get(workspace.id)?.associatedOdds).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(["read", "listed", "exists", "inherited", "unconfirmed_edit", "unknown_event"])(
    "ignores a %s event without writing any binding",
    async (kind) => {
      const fixture = await setupSession();
      try {
        const workspace = await fixture.addWorkspace({ displayName: "workspace-a82f" });
        const result = bindOdd({
          workspaceId: workspace.id,
          oddPath: PRIMARY_ODD,
          event: { kind },
          registry: fixture.registry,
        });
        expect(result.action).toBe("ignored");
        expect(result.primaryOdd).toBeNull();
        expect(result.activeOdd).toBeNull();
        const stored = fixture.registry.workspaces.get(workspace.id);
        expect(stored?.primaryOdd).toBeNull();
        expect(stored?.activeOdd).toBeNull();
        expect(stored?.associatedOdds).toEqual([]);
        expect(stored?.displayName).toBe("workspace-a82f");
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("offers to switch when the ODD already belongs to another workspace", async () => {
    const fixture = await setupSession();
    try {
      const owner = await fixture.addWorkspace({ displayName: "owner-ws" });
      const requester = await fixture.addWorkspace({ displayName: "requester-ws" });
      bindOdd({
        workspaceId: owner.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
      });

      const result = bindOdd({
        workspaceId: requester.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
      });
      expect(result.action).toBe("offer-switch");
      expect(result.ownedBy).toBe(owner.id);
      expect(result.requiresConfirmation).toBe(true);
      expect(result.reason).toContain(owner.id);

      expect(fixture.registry.workspaces.get(requester.id)?.primaryOdd).toBeNull();
      expect(fixture.registry.workspaces.get(owner.id)?.primaryOdd?.path).toBe(PRIMARY_ODD);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not migrate a dirty workspace whose ODD belongs elsewhere", async () => {
    const fixture = await setupSession();
    try {
      const owner = await fixture.addWorkspace({ displayName: "owner-ws" });
      const requester = await fixture.addWorkspace({ displayName: "dirty-ws" });
      bindOdd({
        workspaceId: owner.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
      });
      await writeFile(join(requester.path, "uncommitted.txt"), "local work\n");

      const result = bindOdd({
        workspaceId: requester.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "selected_for_execution" },
        registry: fixture.registry,
      });
      expect(result.action).toBe("offer-switch");
      expect(result.ownedBy).toBe(owner.id);
      expect(result.requiresConfirmation).toBe(true);
      const stored = fixture.registry.workspaces.get(requester.id);
      expect(stored?.primaryOdd).toBeNull();
      expect(stored?.associatedOdds).toEqual([]);
      expect(stored?.path).toBe(requester.path);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps a manual name when the first ODD is bound", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({
        displayName: "my-feature",
        namingSource: "manual",
        provenance: "manual",
      });
      const result = bindOdd({
        workspaceId: workspace.id,
        oddPath: PRIMARY_ODD,
        event: { kind: "created" },
        registry: fixture.registry,
        oddTitle: "Pi Workspaces",
      });
      expect(result.action).toBe("bound-primary");
      const stored = fixture.registry.workspaces.get(workspace.id);
      expect(stored?.displayName).toBe("my-feature");
      expect(stored?.namingSource).toBe("manual");
      expect(stored?.primaryOdd?.path).toBe(PRIMARY_ODD);
    } finally {
      await fixture.cleanup();
    }
  });

  describe("findOddOwner", () => {
    it("finds the workspace owning an ODD by primary path, alias, active or associated ODD", async () => {
      const fixture = await setupSession();
      try {
        const owner = await fixture.addWorkspace({ displayName: "owner-ws" });
        bindOdd({
          workspaceId: owner.id,
          oddPath: PRIMARY_ODD,
          event: { kind: "created" },
          registry: fixture.registry,
        });
        bindOdd({
          workspaceId: owner.id,
          oddPath: SECOND_ODD,
          event: { kind: "created" },
          registry: fixture.registry,
        });
        const repositoryId = owner.repositoryId;

        expect(findOddOwner(fixture.registry, repositoryId, PRIMARY_ODD)?.id).toBe(owner.id);
        expect(findOddOwner(fixture.registry, repositoryId, SECOND_ODD)?.id).toBe(owner.id);
        expect(findOddOwner(fixture.registry, repositoryId, "odd/tasks/none.md")).toBeNull();
      } finally {
        await fixture.cleanup();
      }
    });

    it("can skip one workspace", async () => {
      const fixture = await setupSession();
      try {
        const owner = await fixture.addWorkspace({ displayName: "owner-ws" });
        bindOdd({
          workspaceId: owner.id,
          oddPath: PRIMARY_ODD,
          event: { kind: "created" },
          registry: fixture.registry,
        });

        expect(
          findOddOwner(fixture.registry, owner.repositoryId, PRIMARY_ODD, owner.id),
        ).toBeNull();
      } finally {
        await fixture.cleanup();
      }
    });
  });
});

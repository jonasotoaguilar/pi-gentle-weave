import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquirePrimaryClaim, openRegistry, type Registry } from "../../../lib/registry/index.ts";
import type { WorkspaceRow } from "../../../lib/tui/index.ts";
import { loadManagerData } from "../../../lib/tui/index.ts";
import { harness, managerData, sessionRow, workspaceRow } from "./helpers.ts";

function primaryRow(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return workspaceRow({
    id: "primary:repo-1",
    displayName: "primary checkout",
    isPrimaryCheckout: true,
    branch: "feat/primary-work",
    path: "/tmp/repo",
    sessionCount: 2,
    sessions: [
      sessionRow({ id: "owner-1", name: "Implementing session" }),
      sessionRow({ id: "explorer-1", name: "Exploring session" }),
    ],
    ...overrides,
  });
}

describe("primary checkout claim in the workspace panel", () => {
  it("labels the claim owner as implementing and other primary sessions as exploring", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          primaryRow({
            primaryClaim: { sessionId: "owner-1", branch: "feat/primary-work" },
          }),
        ],
      }),
    });

    const lines = view.render().split("\n");
    const ownerLine = lines.find((line) => line.includes("Implementing session"));
    const explorerLine = lines.find((line) => line.includes("Exploring session"));
    expect(ownerLine).toContain("implementing");
    expect(explorerLine).toContain("exploring");
    expect(explorerLine).not.toContain("implementing");
  });

  it("shows the claim owner and claimed branch in the primary detail", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          primaryRow({
            primaryClaim: { sessionId: "owner-1", branch: "feat/primary-work" },
          }),
        ],
      }),
    });

    const claimLine = view
      .render()
      .split("\n")
      .find((line) => line.includes("claim"));
    expect(claimLine).toContain("Implementing session");
    expect(claimLine).toContain("feat/primary-work");
  });

  it("keeps primary sessions exploring and the checkout unclaimed without a claim", () => {
    const view = harness({
      data: managerData({ workspaces: [primaryRow({ primaryClaim: null })] }),
    });

    const rendered = view.render();
    const lines = rendered.split("\n");
    expect(lines.find((line) => line.includes("Implementing session"))).toContain("exploring");
    expect(lines.find((line) => line.includes("Exploring session"))).toContain("exploring");
    expect(rendered).not.toContain("implementing");
    expect(rendered).toContain("unclaimed");
    // Existing rendering is preserved: the row, facts and sessions list stay.
    expect(rendered).toContain("primary checkout");
    expect(rendered).toContain("feat/primary-work");
    expect(rendered).toContain("Sessions");
  });

  it("leaves non-primary workspaces unchanged", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            sessions: [sessionRow({ id: "managed-1", name: "Managed session" })],
            sessionCount: 1,
          }),
        ],
      }),
    });

    const rendered = view.render();
    expect(rendered).toContain("Managed session");
    expect(rendered).not.toContain("exploring");
    expect(rendered).not.toContain("implementing");
    expect(rendered).not.toContain("unclaimed");
    expect(rendered).not.toContain("claim");
  });
});

describe("primary claim loader surface", () => {
  let stateDir: string;
  let registry: Registry;
  let repositoryId: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "pi-ws-primary-claim-"));
    registry = openRegistry(join(stateDir, "registry.db"));
    repositoryId = registry.repositories.upsert({
      commonDir: join(stateDir, "repo/.git"),
      primaryPath: join(stateDir, "repo"),
    }).id;
  });

  afterEach(async () => {
    registry.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  function primarySession(id: string, name: string): void {
    registry.sessions.upsert({ id, repositoryId, name, file: null, meaningful: true });
  }

  it("surfaces the repository primary claim on the primary checkout row", async () => {
    primarySession("owner-1", "Implementing session");
    primarySession("explorer-1", "Exploring session");
    acquirePrimaryClaim(
      {
        repositoryId,
        owner: { sessionId: "owner-1", pid: process.pid, startMarker: "test-marker" },
        branch: "feat/primary-work",
      },
      { dbPath: registry.dbPath },
    );

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "someone-else",
      currentWorkspaceId: null,
      now: () => 1_000_000,
      probeGit: false,
    });

    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.primaryClaim).toEqual({
      sessionId: "owner-1",
      branch: "feat/primary-work",
    });
    expect(primary?.sessions.map((session) => session.id)).toEqual(
      expect.arrayContaining(["owner-1", "explorer-1"]),
    );
  });

  it("names the claim owner from a large session file whose first user turn sits mid-file", async () => {
    const fillerLine = JSON.stringify({
      type: "message",
      timestamp: "2024-12-03T14:05:00.000Z",
      message: { role: "assistant", content: "x".repeat(1024) },
    });
    const filler = Array.from({ length: 160 }, () => fillerLine).join("\n");
    const dir = join(stateDir, "sessions");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "owner.jsonl");
    await writeFile(
      file,
      `${[
        JSON.stringify({
          type: "session",
          version: 3,
          id: "s",
          cwd: "/x",
          timestamp: "2024-12-03T14:00:00.000Z",
        }),
        filler,
        JSON.stringify({
          type: "message",
          timestamp: "2024-12-03T14:06:00.000Z",
          message: { role: "user", content: "claim owner question" },
        }),
        filler,
      ].join("\n")}\n`,
      "utf8",
    );
    registry.sessions.upsert({ id: "owner-1", repositoryId, file });
    acquirePrimaryClaim(
      {
        repositoryId,
        owner: { sessionId: "owner-1", pid: process.pid, startMarker: "test-marker" },
        branch: "feat/primary-work",
      },
      { dbPath: registry.dbPath },
    );

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "someone-else",
      currentWorkspaceId: null,
      now: () => 1_000_000,
      probeGit: false,
    });
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.sessions.find((session) => session.id === "owner-1")?.name).toBe(
      "claim owner question",
    );
    const view = harness({ data });
    const claimLine = view
      .render()
      .split("\n")
      .find((line) => line.includes("claim"));
    expect(claimLine).toContain("claim owner question");
    expect(claimLine).not.toContain("(unnamed conversation)");
  });

  it("reports no claim when the repository has none", async () => {
    primarySession("explorer-1", "Exploring session");

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "someone-else",
      currentWorkspaceId: null,
      now: () => 1_000_000,
      probeGit: false,
    });

    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.primaryClaim ?? null).toBeNull();
  });
});

import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shortId } from "../../../src/core/ids.ts";
import {
  applyPendingMoves,
  createRootWorkspace,
  relocateWorkspace,
  removeWorkspace,
} from "../../../src/core/lifecycle/index.ts";
import { commitAll, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "./helpers.ts";

const PAYLOAD_MARKER = "PAYLOAD-BODY-MARKER";

async function debugLog(fixture: LifecycleFixture): Promise<string> {
  return readFile(join(fixture.stateDir, "debug.log"), "utf8");
}

function eventNames(log: string): (string | undefined)[] {
  return log
    .trimEnd()
    .split("\n")
    .map((line) => line.split(" ")[1]);
}

describe("debug logging", () => {
  it("writes nothing while it is disabled", async () => {
    const fixture = await setupLifecycle();
    try {
      await createRootWorkspace(fixture.context());
      expect(existsSync(join(fixture.stateDir, "debug.log"))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("records the lifecycle events without payload bodies when it is enabled", async () => {
    const fixture = await setupLifecycle({ debug: true });
    try {
      await writeFileAt(fixture.repo, "notes.md", PAYLOAD_MARKER);
      await commitAll(fixture.repo, "notes");
      const workspace = await createRootWorkspace(fixture.context({ provenance: "automatic" }));
      const parent = join(fixture.root, "repo-worktrees");
      await mkdir(parent, { recursive: true });
      const target = join(parent, `moved-${shortId(workspace.id)}`);
      await relocateWorkspace(fixture.context({ workspaceId: workspace.id, toPath: target }));
      await applyPendingMoves(fixture.context());
      await removeWorkspace(
        fixture.context({
          workspaceId: workspace.id,
          discardDirty: true,
          acknowledgeUniqueCommits: true,
        }),
      );

      const log = await debugLog(fixture);

      expect(eventNames(log)).toEqual(["create", "pending-move", "relocate", "remove"]);
      expect(log).toContain(`workspace=${workspace.id}`);
      expect(log).toContain(`toPath=${target}`);
      expect(log).not.toContain(PAYLOAD_MARKER);
      expect(log).not.toContain("diff=");
      expect(log).not.toContain("command=");
    } finally {
      await fixture.cleanup();
    }
  });
});

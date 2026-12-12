import { afterEach, describe, expect, it } from "vitest";
import type { ChangeEntry } from "../../../src/core/git/index.ts";
import {
  type IntegrationOutcome,
  integrateResult,
  verifyRoleProtection,
} from "../../../src/core/reconcile/index.ts";
import { writeFileAt } from "../git/helpers.ts";
import { createHarness } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

const sourceChange: ChangeEntry = { path: "src/app.ts", status: "modified", mode: "100644" };

describe("verifyRoleProtection", () => {
  it("allows worker changes to proceed", () => {
    const result = verifyRoleProtection("worker", [sourceChange]);
    expect(result.allowed).toEqual([sourceChange]);
    expect(result.unexpected).toEqual([]);
  });

  it("reports every verify change as unexpected instead of merging it", () => {
    const result = verifyRoleProtection("verify", [
      sourceChange,
      { path: "coverage.json", status: "added", mode: "100644" },
    ]);
    expect(result.allowed).toEqual([]);
    expect(result.unexpected.map((entry) => entry.path)).toEqual(["src/app.ts", "coverage.json"]);
    expect(result.unexpected[0]?.reason).toContain("verify");
  });

  it("blocks roles that may not publish into a parent workspace", () => {
    expect(verifyRoleProtection("explore", [sourceChange]).unexpected.length).toBe(1);
    expect(verifyRoleProtection("unknown", [sourceChange]).unexpected.length).toBe(1);
  });

  it("keeps verify source edits out of the parent through integrateResult", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" }, role: "verify" });
    await writeFileAt(fixture.workerPath, "a.txt", "verify rewrote the source\n");
    const changeset = await fixture.capture("verify");

    const outcome: IntegrationOutcome = await integrateResult({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      stateDir: fixture.stateDir,
    });

    expect(outcome.status).toBe("failed");
    expect(outcome.failure).toBe("role_violation");
    expect(outcome.applied).toBe(false);
    expect(outcome.unexpectedChanges.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(outcome.recoveryActions).toContain("discard");
    expect(await fixture.read("a.txt")).toBe("a\n");
    expect(fixture.registry.integrations.get(fixture.integrationId)?.status).toBe("failed");
  });
});

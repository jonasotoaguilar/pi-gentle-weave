import { access, chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultRunner } from "../../../lib/chained-pr/runner.ts";
import { createHarness, git as fixtureGit } from "../git/helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("defaultChainRunner", () => {
  it("neutralizes repository-configured fsmonitor on git calls", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const marker = join(repo, "marker.txt");
    const probe = join(repo, "probe.sh");
    await writeFile(probe, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    await chmod(probe, 0o755);
    await fixtureGit(repo, ["config", "core.fsmonitor", probe]);
    const result = await createDefaultRunner().git(["status", "--porcelain"], repo);
    expect(result.code).toBe(0);
    await expect(access(marker)).rejects.toThrow();
  });
});

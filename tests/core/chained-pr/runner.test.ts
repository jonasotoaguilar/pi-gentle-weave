import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultRunner } from "../../../lib/chained-pr/runner.ts";
import { GitError } from "../../../lib/git/errors.ts";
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

  it("rejects with GitError on timeout and on abort", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const bin = await mkdtemp(join(repo, "fake-bin-"));
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    try {
      await writeFile(join(bin, "git"), "#!/bin/sh\nsleep 5\n");
      await chmod(join(bin, "git"), 0o755);
      await expect(
        createDefaultRunner().git(["status"], repo, undefined, { timeoutMs: 100 }),
      ).rejects.toBeInstanceOf(GitError);
      const controller = new AbortController();
      const promise = createDefaultRunner().git(["status"], repo, undefined, {
        signal: controller.signal,
      });
      controller.abort();
      await expect(promise).rejects.toBeInstanceOf(GitError);
    } finally {
      process.env.PATH = previousPath;
      await rm(bin, { recursive: true, force: true });
    }
  });

  it("rejects promptly on abort even when a grandchild retains the pipes", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const bin = await mkdtemp(join(repo, "fake-bin-"));
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    try {
      await writeFile(join(bin, "git"), "#!/bin/sh\nsleep 2 &\nsleep 2\n");
      await chmod(join(bin, "git"), 0o755);
      const controller = new AbortController();
      const started = Date.now();
      const promise = createDefaultRunner().git(["status"], repo, undefined, {
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 100);
      await expect(promise).rejects.toBeInstanceOf(GitError);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      process.env.PATH = previousPath;
      await rm(bin, { recursive: true, force: true });
    }
  });
});

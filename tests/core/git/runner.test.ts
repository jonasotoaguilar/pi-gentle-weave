import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitError, git, runGit } from "../../../lib/git/index.ts";
import { createHarness, git as fixtureGit } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("runGit", () => {
  it("returns stdout, stderr and code for a successful command", async () => {
    const { repo } = await harness.repo();
    const result = await runGit(repo, ["rev-parse", "--is-inside-work-tree"]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("true");
    expect(result.stderr).toBe("");
  });

  it("returns the exit code instead of throwing when allowFailure is set", async () => {
    const { repo } = await harness.repo();
    const result = await runGit(repo, ["rev-parse", "--verify", "missing-ref"], {
      allowFailure: true,
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr.trim().length).toBeGreaterThan(0);
  });

  it("throws GitError carrying stderr by default", async () => {
    const { repo } = await harness.repo();
    await expect(runGit(repo, ["rev-parse", "--verify", "missing-ref"])).rejects.toBeInstanceOf(
      GitError,
    );
    try {
      await runGit(repo, ["rev-parse", "--verify", "missing-ref"]);
      throw new Error("expected runGit to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GitError);
      const gitError = error as GitError;
      expect(gitError.stderr.length).toBeGreaterThan(0);
      expect(gitError.args).toEqual(["rev-parse", "--verify", "missing-ref"]);
      expect(gitError.message).toContain("missing-ref");
    }
  });

  it("neutralizes repository-configured fsmonitor and hooks", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const marker = join(repo, "marker.txt");
    const hook = join(repo, "probe.sh");
    await writeFile(hook, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    await chmod(hook, 0o755);
    await fixtureGit(repo, ["config", "core.fsmonitor", hook]);
    await fixtureGit(repo, ["config", "core.hooksPath", join(repo, "hooks")]);
    const run = await runGit(repo, ["status", "--porcelain"]);
    expect(run.code).toBe(0);
    await expect(access(marker)).rejects.toThrow();
  });

  it("writes input to the child's stdin", async () => {
    const { repo } = await harness.repo();
    const result = await runGit(repo, ["hash-object", "-w", "--stdin"], {
      input: Buffer.from("hello from stdin\n"),
    });
    const blob = result.stdout.trim();
    const content = await fixtureGit(repo, ["cat-file", "-p", blob]);
    expect(content).toBe("hello from stdin\n");
  });

  it("merges env overrides into the child environment", async () => {
    const { repo } = await harness.repo();
    const result = await runGit(repo, ["config", "--get", "pi.env.test"], {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "pi.env.test",
        GIT_CONFIG_VALUE_0: "from-env",
      },
    });
    expect(result.stdout.trim()).toBe("from-env");
  });

  it("rejects with GitError when the timeout elapses", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const bin = await mkdtemp(join(repo, "fake-bin-"));
    try {
      await writeFile(join(bin, "git"), "#!/bin/sh\nsleep 5\n");
      await chmod(join(bin, "git"), 0o755);
      const started = Date.now();
      await expect(
        runGit(repo, ["status"], {
          timeoutMs: 100,
          env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
        }),
      ).rejects.toBeInstanceOf(GitError);
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });

  it("rejects with GitError when the AbortSignal fires", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const bin = await mkdtemp(join(repo, "fake-bin-"));
    try {
      await writeFile(join(bin, "git"), "#!/bin/sh\nsleep 5\n");
      await chmod(join(bin, "git"), 0o755);
      const controller = new AbortController();
      const promise = runGit(repo, ["status"], {
        signal: controller.signal,
        env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      controller.abort();
      await expect(promise).rejects.toBeInstanceOf(GitError);
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(runGit(repo, ["status"], { signal: preAborted.signal })).rejects.toBeInstanceOf(
        GitError,
      );
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });

  it("does not crash with EPIPE when git exits before reading stdin", async () => {
    if (process.platform === "win32") return;
    const { repo } = await harness.repo();
    const bin = await mkdtemp(join(repo, "fake-bin-"));
    try {
      await writeFile(join(bin, "git"), "#!/bin/sh\nexit 0\n");
      await chmod(join(bin, "git"), 0o755);
      const result = await runGit(repo, ["hash-object", "-w", "--stdin"], {
        input: Buffer.alloc(1024 * 1024, "x"),
        env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      expect(result.code).toBe(0);
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });

  it("passes cwd through so relative git paths resolve from there", async () => {
    const { repo } = await harness.repo();
    await fixtureGit(repo, ["config", "pi.test.value", "yes"]);
    const result = await runGit(repo, ["config", "--get", "pi.test.value"]);
    expect(result.stdout.trim()).toBe("yes");
  });
});

describe("git helper", () => {
  it("returns trimmed stdout", async () => {
    const { repo } = await harness.repo();
    const value = await git(repo, ["rev-parse", "--is-inside-work-tree"]);
    expect(value).toBe("true");
  });
});

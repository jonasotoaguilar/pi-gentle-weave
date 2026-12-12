import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repoFile = (path: string) => new URL(`../${path}`, import.meta.url).pathname;

const GH_STUB = `#!/bin/sh
echo "gh $*" >> "$CALLS"
case "$1" in
  api)
    case "$2" in
      *check-runs*) printf '%s' "$GH_CHECKS_JSON"; exit 0 ;;
      *) printf '%s\\n' "$GH_API_STDERR" >&2; exit "\${GH_API_EXIT:-0}" ;;
    esac ;;
  *) exit 0 ;;
esac
`;

const NPM_STUB = `#!/bin/sh
echo "npm $*" >> "$CALLS"
case "$1" in
  view) printf '%s\\n' "$NPM_VIEW_STDERR" >&2; exit "\${NPM_VIEW_EXIT:-0}" ;;
  *) exit 0 ;;
esac
`;

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "release-contract-"));
  cleanups.push(dir);
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  const calls = join(dir, "calls.log");
  execFileSync("mkdir", [bin, repo]);
  writeFileSync(calls, "");
  for (const [name, body] of [
    ["gh", GH_STUB],
    ["npm", NPM_STUB],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Release test");
  git("config", "user.email", "release@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({
      name: "@example/pkg",
      version: "1.2.3",
      license: "MIT",
      repository: { url: "git+https://github.com/example/repo.git" },
    }),
  );
  git("add", ".");
  git("commit", "-q", "-m", "release");
  git("remote", "add", "origin", ".");
  const run = (script: string, env: Record<string, string> = {}) => {
    const result = spawnSync("bash", [repoFile(`scripts/${script}`)], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CALLS: calls,
        RELEASE_TAG: "v1.2.3",
        RELEASE_COMMIT: git("rev-parse", "HEAD"),
        RELEASE_REPOSITORY: "example/repo",
        ...env,
      },
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls: readFileSync(calls, "utf8"),
    };
  };
  return { git, run };
}

const check = (over: Record<string, unknown>) => ({
  id: 1,
  name: "ci",
  status: "completed",
  conclusion: "success",
  app: { slug: "github-actions" },
  ...over,
});
const checks = (...runs: unknown[]) => JSON.stringify({ check_runs: runs });

describe("release workflow trigger", () => {
  it("subscribes only to numeric version tag pushes", () => {
    const yaml = readFileSync(repoFile(".github/workflows/release.yml"), "utf8");
    expect(yaml.match(/^on:\n(?: +[^\n]*\n)+/m)?.[0]).toBe(
      'on:\n  push:\n    tags:\n      - "v[0-9]+.[0-9]+.[0-9]+"\n',
    );
  });
});

describe("release-preflight", () => {
  it("rejects an annotated tag that points away from the event commit", () => {
    const { git, run } = fixture();
    git("tag", "-a", "v1.2.3", "-m", "old");
    git("commit", "-q", "--allow-empty", "-m", "event");
    const result = run("release-preflight", {
      RELEASE_COMMIT: git("rev-parse", "HEAD"),
      GH_CHECKS_JSON: checks(check({})),
    });
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/tag v1\.2\.3 points at/);
    expect(result.calls).not.toMatch(/npm ci/);
  });

  it("passes when the latest ci run from GitHub Actions succeeded", () => {
    const { git, run } = fixture();
    git("tag", "-a", "v1.2.3", "-m", "release");
    const result = run("release-preflight", { GH_CHECKS_JSON: checks(check({})) });
    expect(result.output).toMatch(/preflight ok/);
    expect(result.status).toBe(0);
  });

  it("rejects a success posted by another app", () => {
    const { git, run } = fixture();
    git("tag", "-a", "v1.2.3", "-m", "release");
    const result = run("release-preflight", {
      GH_CHECKS_JSON: checks(check({ app: { slug: "other-app" } })),
    });
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/required check 'ci' is 'missing'/);
  });

  it("rejects when a newer ci run is still in progress", () => {
    const { git, run } = fixture();
    git("tag", "-a", "v1.2.3", "-m", "release");
    const result = run("release-preflight", {
      GH_CHECKS_JSON: checks(
        check({ id: 1 }),
        check({ id: 2, status: "in_progress", conclusion: null }),
      ),
    });
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/required check 'ci' is 'in_progress'/);
  });

  it("rejects a failed ci run", () => {
    const { git, run } = fixture();
    git("tag", "-a", "v1.2.3", "-m", "release");
    const result = run("release-preflight", {
      GH_CHECKS_JSON: checks(check({ conclusion: "failure" })),
    });
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/required check 'ci' is 'failure'/);
  });
});

describe("release-publish", () => {
  it("creates the release when the lookup reports not found", () => {
    const { run } = fixture();
    const result = run("release-publish", {
      GH_API_EXIT: "1",
      GH_API_STDERR: "gh: Not Found (HTTP 404)",
    });
    expect(result.status).toBe(0);
    expect(result.calls).toMatch(/gh release create v1\.2\.3/);
  });

  it("does not create the release when the lookup fails for another reason", () => {
    const { run } = fixture();
    const result = run("release-publish", {
      GH_API_EXIT: "1",
      GH_API_STDERR: "gh: Service Unavailable (HTTP 503)",
    });
    expect(result.status).not.toBe(0);
    expect(result.calls).not.toMatch(/release create/);
  });

  it("skips creation when the release already exists", () => {
    const { run } = fixture();
    const result = run("release-publish");
    expect(result.status).toBe(0);
    expect(result.calls).not.toMatch(/release create/);
  });
});

describe("release-npm", () => {
  it("publishes when the registry reports the version as not found", () => {
    const { run } = fixture();
    const result = run("release-npm", {
      NPM_VIEW_EXIT: "1",
      NPM_VIEW_STDERR: "npm error code E404",
    });
    expect(result.status).toBe(0);
    expect(result.calls).toMatch(/npm publish --access public --provenance/);
  });

  it("does not publish when the registry lookup fails for another reason", () => {
    const { run } = fixture();
    const result = run("release-npm", {
      NPM_VIEW_EXIT: "1",
      NPM_VIEW_STDERR: "npm error code E503",
    });
    expect(result.status).not.toBe(0);
    expect(result.calls).not.toMatch(/npm publish/);
  });

  it("skips publishing when the version already exists", () => {
    const { run } = fixture();
    const result = run("release-npm");
    expect(result.status).toBe(0);
    expect(result.calls).not.toMatch(/npm publish/);
  });
});

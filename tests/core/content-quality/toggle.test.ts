import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONTENT_QUALITY_EXCLUDE_MARKER_OFF,
  CONTENT_QUALITY_EXCLUDE_MARKER_ON,
  clearContentQualityToggle,
  effectiveHooksEnabled,
  readContentQualityToggle,
  resolveCommonExcludePath,
  setContentQualityToggle,
} from "../../../lib/content-quality/toggle.ts";
import { commitAll, createHarness, git, writeFileAt } from "../git/helpers.ts";

const harness = createHarness();
let repo = "";
let root = "";
let prevGlobal: string | undefined;
let prevNoSystem: string | undefined;

beforeAll(() => {
  prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
});
beforeEach(async () => {
  const fixture = await harness.repo();
  repo = fixture.repo;
  root = fixture.root;
});
afterEach(async () => {
  await harness.cleanup();
});

async function excludePath(cwd: string): Promise<string> {
  const resolved = await resolveCommonExcludePath(cwd);
  if (resolved === null) throw new Error("expected a common exclude path");
  return resolved;
}

async function excludeText(cwd: string): Promise<string> {
  return readFile(await excludePath(cwd), "utf8").catch(() => "");
}

function countLine(text: string, line: string): number {
  return text.split("\n").filter((l) => l === line).length;
}

async function seedRepo(): Promise<void> {
  await writeFileAt(repo, "README.md", "hi\n");
  await commitAll(repo, "base");
}

describe("content-quality toggle engine", () => {
  it("reports not-git without writing anything", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    const read = await readContentQualityToggle(plain);
    expect(read.state).toBe("never");
    expect(read.notGit).toBe(true);
    expect(await resolveCommonExcludePath(plain)).toBeNull();

    const on = await setContentQualityToggle(plain, "on");
    expect(on.ok).toBe(false);
    expect(on.message.toLowerCase()).toContain("not a git");
    const cleared = await clearContentQualityToggle(plain);
    expect(cleared.ok).toBe(false);
    expect(existsSync(join(plain, ".git"))).toBe(false);
    expect(existsSync(join(plain, ".gitignore"))).toBe(false);
  });

  it("defaults to never with no marker line", async () => {
    await seedRepo();
    const read = await readContentQualityToggle(repo);
    expect(read.state).toBe("never");
    expect(read.notGit).toBeUndefined();
    expect(read.excludePath).toContain(join("info", "exclude"));
  });

  it("set on writes the marker exactly once and reads on; repeated on stays once", async () => {
    await seedRepo();
    const first = await setContentQualityToggle(repo, "on");
    expect(first.ok).toBe(true);
    expect(first.state).toBe("on");
    expect(countLine(await excludeText(repo), CONTENT_QUALITY_EXCLUDE_MARKER_ON)).toBe(1);
    expect((await readContentQualityToggle(repo)).state).toBe("on");

    const again = await setContentQualityToggle(repo, "on");
    expect(again.ok).toBe(true);
    expect(countLine(await excludeText(repo), CONTENT_QUALITY_EXCLUDE_MARKER_ON)).toBe(1);
    expect(existsSync(join(repo, ".gitignore"))).toBe(false);
  });

  it("set off after on replaces (no duplicate, no stale on line)", async () => {
    await seedRepo();
    await setContentQualityToggle(repo, "on");
    const off = await setContentQualityToggle(repo, "off");
    expect(off.ok).toBe(true);
    expect(off.state).toBe("off");
    const text = await excludeText(repo);
    expect(countLine(text, CONTENT_QUALITY_EXCLUDE_MARKER_OFF)).toBe(1);
    expect(countLine(text, CONTENT_QUALITY_EXCLUDE_MARKER_ON)).toBe(0);
    expect((await readContentQualityToggle(repo)).state).toBe("off");
  });

  it("clear removes only our line and leaves other exclude content intact", async () => {
    await seedRepo();
    const path = await excludePath(repo);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "# a user comment\n/somewhere/\n\nkeep-me\n");
    await setContentQualityToggle(repo, "on");
    const cleared = await clearContentQualityToggle(repo);
    expect(cleared.ok).toBe(true);
    expect(cleared.state).toBe("never");
    expect(await readFile(path, "utf8")).toBe("# a user comment\n/somewhere/\n\nkeep-me\n");
    expect((await readContentQualityToggle(repo)).state).toBe("never");
    // Clearing again is a no-op success.
    expect((await clearContentQualityToggle(repo)).ok).toBe(true);
    expect(await readFile(path, "utf8")).toBe("# a user comment\n/somewhere/\n\nkeep-me\n");
  });

  it("round-trips an exclude with no final newline", async () => {
    const path = await excludePath(repo);
    const before = Buffer.from("/local-only/");
    await writeFile(path, before);
    expect((await setContentQualityToggle(repo, "on")).ok).toBe(true);
    expect((await clearContentQualityToggle(repo)).ok).toBe(true);
    expect(await readFile(path)).toEqual(before);
  });

  it("tolerates an absent exclude file by creating it", async () => {
    await seedRepo();
    const path = await excludePath(repo);
    await unlink(path).catch(() => undefined);
    expect(existsSync(path)).toBe(false);
    const on = await setContentQualityToggle(repo, "off");
    expect(on.ok).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(countLine(await excludeText(repo), CONTENT_QUALITY_EXCLUDE_MARKER_OFF)).toBe(1);
  });

  it("a linked worktree shares the marker through the common dir", async () => {
    await seedRepo();
    const wt = join(root, "linked");
    await git(repo, ["worktree", "add", "-q", wt]);
    expect(await setContentQualityToggle(wt, "on")).toMatchObject({ ok: true, state: "on" });
    expect((await readContentQualityToggle(repo)).state).toBe("on");
    expect((await readContentQualityToggle(wt)).state).toBe("on");
    expect(countLine(await excludeText(repo), CONTENT_QUALITY_EXCLUDE_MARKER_ON)).toBe(1);

    expect((await clearContentQualityToggle(repo)).ok).toBe(true);
    expect((await readContentQualityToggle(wt)).state).toBe("never");
  });
});

describe("effectiveHooksEnabled precedence", () => {
  it("defaults off and follows config when there is no marker", () => {
    expect(effectiveHooksEnabled({ marker: "never", configEnabled: false })).toBe(false);
    expect(effectiveHooksEnabled({ marker: "never", configEnabled: true })).toBe(true);
  });

  it("marker overrides config in both directions", () => {
    expect(effectiveHooksEnabled({ marker: "on", configEnabled: false })).toBe(true);
    expect(effectiveHooksEnabled({ marker: "off", configEnabled: true })).toBe(false);
    expect(effectiveHooksEnabled({ marker: "on", configEnabled: true })).toBe(true);
    expect(effectiveHooksEnabled({ marker: "off", configEnabled: false })).toBe(false);
  });
});

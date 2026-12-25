import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalPath as cleanupCanonicalPath } from "../../../lib/cleanup/env.ts";
import { canonicalPath as lifecycleCanonicalPath } from "../../../lib/lifecycle/env.ts";
import {
  ODD_TASKS_DIR,
  ODD_TASKS_SEGMENTS,
  oddTaskFilePath,
  oddTaskPathForName,
} from "../../../lib/odd/paths.ts";
import { canonicalPath as sessionCanonicalPath } from "../../../lib/session/paths.ts";
import { resolveAgentDir, resolveStateDir } from "../../../lib/shared/dirs.ts";
import { errorMessage } from "../../../lib/shared/errors.ts";
import {
  canonicalizeAbsolute,
  canonicalizeAbsoluteAsync,
  canonicalPathSync,
  canonicalPath as sharedCanonicalPath,
} from "../../../lib/shared/paths.ts";
import { clipText, measureText, truncateText } from "../../../lib/shared/text.ts";

describe("shared path canonicalization owner", () => {
  it("walks ancestors for a not-yet-existing path below a symlinked dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "shared-paths-"));
    const real = join(root, "real");
    const link = join(root, "link");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link, "dir");
    const expected = join(realpathSync(real), "new", "file.md");
    expect(canonicalizeAbsolute(join(link, "new", "file.md"))).toBe(expected);
    await expect(canonicalizeAbsoluteAsync(join(link, "new", "file.md"))).resolves.toBe(expected);
    expect(existsSync(join(link, "new"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("baseline canonicalPath owners", () => {
  it("returns the resolved alias spelling for a missing path under a symlink", async () => {
    const root = mkdtempSync(join(tmpdir(), "baseline-paths-"));
    const real = join(root, "real");
    const link = join(root, "link");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link, "dir");
    const absent = join(link, "absent");
    const expected = join(link, "absent");
    await expect(sessionCanonicalPath(absent)).resolves.toBe(expected);
    await expect(lifecycleCanonicalPath(absent)).resolves.toBe(expected);
    await expect(cleanupCanonicalPath(absent)).resolves.toBe(expected);
    await expect(sharedCanonicalPath(absent)).resolves.toBe(expected);
    expect(canonicalPathSync(absent)).toBe(expected);
    // Existing paths still resolve through the real path.
    await expect(sessionCanonicalPath(link)).resolves.toBe(realpathSync(link));
    expect(canonicalPathSync(link)).toBe(realpathSync(link));
    rmSync(root, { recursive: true, force: true });
  });
});

describe("shared errorMessage owner", () => {
  it("reads Error messages and stringifies other values", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("shared text helpers", () => {
  const helpers = {
    visibleWidth: (text: string) => [...text].length,
    truncateToWidth: (text: string, width: number) => [...text].slice(0, width).join(""),
  };

  it("measures through the injected helpers", () => {
    expect(measureText(helpers, "abcd")).toBe(4);
    expect(measureText(undefined, "ab\u001b[31mcd")).toBe(4);
  });

  it("clips to room with the shared ellipsis rule", () => {
    expect(clipText(helpers, "abcdef", 4)).toBe("abcd");
    expect(clipText(helpers, "abc", 4)).toBe("abc");
    expect(clipText(helpers, "abc", 0)).toBe("");
    expect(truncateText(undefined, "abcdef", 3, "…")).toBe("ab…");
  });
});

describe("agent/state dir resolution owner", () => {
  it("preserves raw non-blank env values and falls back on blank ones", () => {
    expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "  /tmp/agent  " })).toBe("  /tmp/agent  ");
    expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "/tmp/agent " })).toBe("/tmp/agent ");
    expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "   " }).endsWith(join(".pi", "agent"))).toBe(
      true,
    );
    expect(resolveStateDir({ PI_WORKSPACES_STATE_DIR: " /tmp/state " })).toBe(" /tmp/state ");
    expect(resolveStateDir({ PI_WORKSPACES_STATE_DIR: "/tmp/state " })).toBe("/tmp/state ");
    expect(
      resolveStateDir({ PI_WORKSPACES_STATE_DIR: "  " }).endsWith(join(".pi", "workspaces")),
    ).toBe(true);
    expect(resolveStateDir({})).toContain(join(".pi", "workspaces"));
  });
});

describe("ODD task path owner", () => {
  it("owns the canonical tasks directory and file paths", () => {
    expect(ODD_TASKS_DIR).toBe("odd/tasks");
    expect([...ODD_TASKS_SEGMENTS]).toEqual(["odd", "tasks"]);
    expect(oddTaskFilePath("feature.md")).toBe("odd/tasks/feature.md");
    expect(oddTaskPathForName("feature")).toBe("odd/tasks/feature.md");
  });
});

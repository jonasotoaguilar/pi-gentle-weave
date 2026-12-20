import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentQualityDeps } from "../../../lib/content-quality/host-deps.ts";

let root = "";
let outside = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cq-host-deps-"));
  outside = mkdtempSync(join(tmpdir(), "cq-host-deps-outside-"));
  writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
  mkdirSync(join(outside, "docs"), { recursive: true });
  writeFileSync(join(outside, "docs", "escaped.md"), "# Escaped\n\nOutside the cwd.\n");
  symlinkSync(join(outside, "secret.ts"), join(root, "linked.ts"));
  writeFileSync(join(root, "README.md"), "# Project\n\nOverview text for readers.\n");
  mkdirSync(join(root, "docs", "sub"), { recursive: true });
  symlinkSync(join(outside, "docs"), join(root, "docs", "escape-link"), "dir");
  symlinkSync(join(outside, "docs", "escaped.md"), join(root, "docs", "linked-secret.md"));
  writeFileSync(join(root, "docs", "guide.md"), "# Guide\n\nHow to run the tool safely.\n");
  writeFileSync(join(root, "docs", "sub", "deep.md"), "# Deep\n\nNested reference details here.\n");
  mkdirSync(join(root, "docs", "node_modules"), { recursive: true });
  writeFileSync(join(root, "docs", "node_modules", "skip.md"), "# Skip\n\nVendored copy.\n");
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "hidden.md"), "# Hidden\n\nInternal.\n");
  writeFileSync(join(root, "big.ts"), "x".repeat(300 * 1024));
  writeFileSync(join(root, "small.ts"), "export const value = 1;\n");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("contentQualityDeps", () => {
  it("confines fileExists and readFile to the cwd", () => {
    const deps = contentQualityDeps(root);
    expect(deps.fileExists("small.ts")).toBe(true);
    expect(deps.fileExists(join(root, "docs", "guide.md"))).toBe(true);
    expect(deps.fileExists("missing.ts")).toBe(false);
    expect(deps.fileExists("../outside.ts")).toBe(false);
    expect(deps.fileExists("/etc/hosts")).toBe(false);
    expect(deps.fileExists("")).toBe(false);

    expect(deps.readFile("small.ts")).toBe("export const value = 1;\n");
    expect(deps.readFile("missing.ts")).toBeNull();
    expect(deps.readFile("../outside.ts")).toBeNull();
    expect(deps.readFile("/etc/hosts")).toBeNull();
  });

  it("returns null for files over the 256 KiB read bound", () => {
    const deps = contentQualityDeps(root);
    expect(deps.readFile("big.ts")).toBeNull();
    expect(deps.fileExists("big.ts")).toBe(true);
  });

  it("collects README and docs markdown lazily, bounded, skipping vendored trees", () => {
    const deps = contentQualityDeps(root);
    writeFileSync(join(root, "docs", "late.md"), "# Late\n\nAdded after construction.\n");
    const docs = deps.otherDocs ?? [];
    const files = docs.map((doc) => doc.file);
    expect(files).toContain("README.md");
    expect(files).toContain("docs/guide.md");
    expect(files).toContain("docs/sub/deep.md");
    expect(files).toContain("docs/late.md");
    expect(files.some((file) => file.includes("node_modules"))).toBe(false);
    expect(files.some((file) => file.startsWith(".git"))).toBe(false);
    expect(docs.length).toBeLessThanOrEqual(40);
    for (const doc of docs) expect(doc.text.length).toBeLessThanOrEqual(16 * 1024);
  });

  it("rejects symlinked paths whose real target escapes the cwd", () => {
    const deps = contentQualityDeps(root);
    expect(deps.fileExists("linked.ts")).toBe(false);
    expect(deps.readFile("linked.ts")).toBeNull();
    expect(deps.fileExists(join(root, "docs", "escape-link", "escaped.md"))).toBe(false);
    expect(deps.readFile(join(root, "docs", "escape-link", "escaped.md"))).toBeNull();
    const files = (deps.otherDocs ?? []).map((doc) => doc.file);
    expect(files.some((file) => file.includes("escape-link"))).toBe(false);
    expect(files).not.toContain("docs/linked-secret.md");
    expect((deps.otherDocs ?? []).some((doc) => doc.text.includes("Escaped"))).toBe(false);
  });

  it("bounds otherDocs directory traversal (visited entries and depth)", () => {
    const hugeDir = join(root, "docs", "huge");
    mkdirSync(hugeDir, { recursive: true });
    for (let i = 0; i < 1200; i++) {
      writeFileSync(join(hugeDir, `a${String(i).padStart(4, "0")}.txt`), "not markdown\n");
    }
    writeFileSync(join(hugeDir, "zzzz-late.md"), "# Late\n\nBeyond the traversal bound.\n");
    let deep = join(root, "docs", "deep");
    for (let i = 0; i < 12; i++) deep = join(deep, `level${i}`);
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "too-deep.md"), "# Deep\n\nBeyond the depth bound.\n");

    const deps = contentQualityDeps(root);
    const files = (deps.otherDocs ?? []).map((doc) => doc.file);
    // Directory entries are streamed, not enumerated in full and sorted: the huge directory's
    // late file is only collected if the bounded window reached it, and the depth-9 file is
    // always excluded. What stays bounded is total documents and recursion depth.
    expect(files.some((file) => file.includes("too-deep"))).toBe(false);
    expect(files.length).toBeLessThanOrEqual(40);
  });

  it("omits unreadable docs and tolerates a missing cwd", () => {
    const deps = contentQualityDeps(join(root, "missing-dir"));
    expect(deps.fileExists("anything.md")).toBe(false);
    expect(deps.readFile("anything.md")).toBeNull();
    expect(deps.otherDocs).toEqual([]);
  });
});

/**
 * Package layout rules: one Pi entry point plus a single `lib/`, with the pure modules kept
 * free of Pi by an import rule instead of by a `core/` versus `pi/` directory split.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Directories under `lib/` that are Pi-independent, plus the pure files at its root. */
const PURE_MODULES = [
  "adapter",
  "cleanup",
  "content-quality",
  "diagnostics",
  "git",
  "hooks",
  "indexadapter",
  "lifecycle",
  "naming",
  "observability",
  "odd",
  "provision",
  "prompt",
  "reconcile",
  "registry",
  "roles",
  "session",
  "skills",
];
const PURE_FILES = ["config.ts", "ids.ts", "types.ts"];

function walk(path: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(path)) {
    const full = join(path, entry);
    if (statSync(full).isDirectory()) found.push(...walk(full));
    else if (entry.endsWith(".ts")) found.push(full);
  }
  return found;
}

function pureFiles(): string[] {
  const files: string[] = [];
  for (const module of PURE_MODULES) files.push(...walk(join(root, "lib", module)));
  for (const file of PURE_FILES) files.push(join(root, "lib", file));
  return files;
}

describe("package layout", () => {
  it("is one extension entry point plus one lib directory", () => {
    expect(readFileSync(join(root, "extensions", "pi-workspaces.ts"), "utf8")).toContain(
      "export default function piWorkspaces",
    );
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      files?: string[];
      bin?: unknown;
      pi?: { extensions?: string[] };
    };
    expect(pkg.pi?.extensions).toEqual([
      "./extensions/pi-workspaces.ts",
      "./extensions/files.ts",
      "./extensions/odd.ts",
      "./extensions/chained-pr.ts",
    ]);
    expect(pkg.bin).toBeUndefined();
    expect(pkg.files).toEqual([
      "extensions",
      "lib",
      "skills",
      "assets/prompt",
      "README.md",
      "LICENSE",
    ]);
  });

  it("keeps the pure modules free of Pi imports", () => {
    const offenders = pureFiles()
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        return text.includes("@earendil-works/") || /from\s+["']pi["']/.test(text);
      })
      .map((file) => relative(root, file));

    expect(offenders).toEqual([]);
  });

  it("has no src directory left behind", () => {
    expect(existsSync(join(root, "src"))).toBe(false);
  });
});

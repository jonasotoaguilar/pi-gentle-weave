import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import piWorkspaces from "../../extensions/pi-workspaces.ts";

const repoFile = (path: string) => new URL(`../../${path}`, import.meta.url);

describe("packaged extension entry", () => {
  it("exports the synchronous Pi factory", () => {
    expect(typeof piWorkspaces).toBe("function");
  });

  it("declares the implemented entry point in package.json", () => {
    const manifest = JSON.parse(readFileSync(repoFile("package.json"), "utf8")) as {
      pi?: { extensions?: string[] };
      bin?: Record<string, string>;
    };
    expect(manifest.pi?.extensions).toEqual([
      "./extensions/pi-workspaces.ts",
      "./extensions/files.ts",
      "./extensions/odd.ts",
      "./extensions/chained-pr.ts",
    ]);
    // The package ships no launcher: the entry point is the extension itself.
    expect(manifest.bin).toBeUndefined();
  });
});

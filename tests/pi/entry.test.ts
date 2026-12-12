import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import piWorkspaces from "../../src/pi/extension.ts";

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
    expect(manifest.pi?.extensions).toEqual(["./src/pi/extension.ts"]);
    expect(manifest.bin?.["pi-workspaces"]).toBe("./src/cli/launch.ts");
  });
});

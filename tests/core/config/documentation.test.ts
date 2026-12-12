import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../../src/core/config.ts";

const configuration = fileURLToPath(new URL("../../../docs/configuration.md", import.meta.url));

describe("documented configuration", () => {
  it("ships the documented relocation and debug defaults", () => {
    expect(defaultConfig.relocation.deferred).toBe(true);
    expect(defaultConfig.debug).toBe(false);
  });

  it("documents only capabilities that exist in code", async () => {
    const doc = await readFile(configuration, "utf8");

    expect(doc).not.toMatch(/no debug log sink/i);
    expect(doc).not.toMatch(/does not change behavior yet/i);
    expect(doc).toContain("applyPendingMoves");
    expect(doc).toContain("debug.log");
  });
});

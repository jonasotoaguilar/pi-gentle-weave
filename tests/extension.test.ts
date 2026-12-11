import { describe, expect, it } from "vitest";
import piWorkspaces from "../src/extension.ts";

describe("extension entry point", () => {
  it("exports a synchronous registration function", () => {
    expect(typeof piWorkspaces).toBe("function");
  });
});

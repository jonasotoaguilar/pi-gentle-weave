import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../../lib/config.ts";
import { resolveConfig, SETTINGS_KEY } from "../../../lib/config-host.ts";
import { defaultContentQualityConfig } from "../../../lib/content-quality/policy/profile.ts";

function layer(value: unknown): Record<string, unknown> {
  return { [SETTINGS_KEY]: value };
}

describe("contentQuality configuration layer", () => {
  it("ships the content quality defaults in the workspace defaults", () => {
    expect(defaultConfig.contentQuality).toEqual(defaultContentQualityConfig);
    expect(resolveConfig().contentQuality).toEqual(defaultContentQualityConfig);
    expect(resolveConfig(layer({})).contentQuality).toEqual(defaultContentQualityConfig);
  });

  it("applies valid overrides for every field", () => {
    const config = resolveConfig(
      layer({
        contentQuality: {
          enabled: false,
          surfaces: { comment: "off", docs: "off" },
          rules: { "CQ-UI-006": "note", "CQ-COM-003": "review" },
          terminology: { Delete: ["Remove"] },
          exclusions: ["docs/generated/**"],
          maxFindingsPerToolCall: 5,
          maxFindingsPerSession: 20,
          maxContentBytesPerCall: 8192,
        },
      }),
    );
    expect(config.contentQuality).toEqual({
      enabled: false,
      surfaces: {
        comment: "off",
        docstring: "on",
        "ui.copy": "on",
        "cli.text": "on",
        "agent.tool": "on",
        docs: "off",
      },
      rules: { "CQ-UI-006": "note", "CQ-COM-003": "review" },
      terminology: { Delete: ["Remove"] },
      exclusions: ["docs/generated/**"],
      maxFindingsPerToolCall: 5,
      maxFindingsPerSession: 20,
      maxContentBytesPerCall: 8192,
    });
  });

  it("ignores wrong types and keeps the lower layer values", () => {
    const config = resolveConfig(
      layer({
        contentQuality: {
          enabled: "off",
          surfaces: { comment: "loud", "ui.copy": 1, bogus: "off" },
          rules: { "CQ-COM-001": "loud", "CQ-XXX-999": "review" },
          terminology: { Delete: "Remove", Keep: ["Stay", 42] },
          exclusions: "docs/**",
          maxFindingsPerToolCall: 0,
          maxFindingsPerSession: -2,
          maxContentBytesPerCall: "65536",
        },
      }),
    );
    expect(config.contentQuality.enabled).toBe(true);
    expect(config.contentQuality.surfaces).toEqual(defaultContentQualityConfig.surfaces);
    expect(config.contentQuality.rules).toEqual({});
    expect(config.contentQuality.terminology).toEqual({ Keep: ["Stay"] });
    expect(config.contentQuality.exclusions).toEqual([]);
    expect(config.contentQuality.maxFindingsPerToolCall).toBe(3);
    expect(config.contentQuality.maxFindingsPerSession).toBe(12);
    expect(config.contentQuality.maxContentBytesPerCall).toBe(65536);
  });

  it("merges partial maps per key across layers", () => {
    const config = resolveConfig(
      layer({
        contentQuality: {
          surfaces: { comment: "off" },
          rules: { "CQ-COM-001": "note" },
          terminology: { Delete: ["Remove"] },
        },
      }),
      layer({
        contentQuality: {
          surfaces: { docs: "off" },
          rules: { "CQ-DOC-001": "off" },
          terminology: { Archive: ["Box"] },
        },
      }),
    );
    expect(config.contentQuality.surfaces.comment).toBe("off");
    expect(config.contentQuality.surfaces.docs).toBe("off");
    expect(config.contentQuality.surfaces.docstring).toBe("on");
    expect(config.contentQuality.rules).toEqual({ "CQ-COM-001": "note", "CQ-DOC-001": "off" });
    expect(config.contentQuality.terminology).toEqual({ Delete: ["Remove"], Archive: ["Box"] });
  });

  it("replaces the exclusions list wholesale instead of concatenating", () => {
    const config = resolveConfig(
      layer({ contentQuality: { exclusions: ["a/**", "b/**"] } }),
      layer({ contentQuality: { exclusions: ["c/**"] } }),
    );
    expect(config.contentQuality.exclusions).toEqual(["c/**"]);
  });

  it("ignores a non-object contentQuality section", () => {
    for (const value of ["on", 42, null, []]) {
      expect(resolveConfig(layer({ contentQuality: value })).contentQuality).toEqual(
        defaultContentQualityConfig,
      );
    }
  });
});

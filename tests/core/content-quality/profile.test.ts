import { describe, expect, it } from "vitest";
import { DEFAULT_EXCLUDED_PATH_GLOBS, RULES } from "../../../lib/content-quality/policy/catalog.ts";
import {
  type ContentQualityConfig,
  defaultContentQualityConfig,
  isRuleEnabled,
  MAX_ITEM_BYTES,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

function config(overrides: Partial<ContentQualityConfig> = {}): ContentQualityConfig {
  // Active profile by default: the shipped config default is off (T13), so
  // evaluation tests opt in explicitly.
  return { ...structuredClone(defaultContentQualityConfig), enabled: true, ...overrides };
}

describe("content quality profile defaults", () => {
  it("ships the documented defaults", () => {
    expect(defaultContentQualityConfig).toEqual({
      enabled: false,
      surfaces: {
        comment: "on",
        docstring: "on",
      },
      rules: {},
      terminology: {},
      exclusions: [],
      maxFindingsPerToolCall: 3,
      maxFindingsPerSession: 12,
      maxContentBytesPerCall: 65536,
    });
    expect(MAX_ITEM_BYTES).toBe(4096);
  });

  it("resolves catalog defaults with every surface on", () => {
    const profile = resolveProfile(config());
    expect(profile.enabled).toBe(true);
    expect(profile.surfaces).toEqual(["comment", "docstring"]);
    for (const rule of RULES) {
      expect(profile.rules[rule.id], rule.id).toBe("on");
    }
    expect(profile.exclusions).toEqual([...DEFAULT_EXCLUDED_PATH_GLOBS]);
    expect(profile.maxFindingsPerToolCall).toBe(3);
    expect(profile.maxFindingsPerSession).toBe(12);
    expect(profile.maxContentBytesPerCall).toBe(65536);
    expect(isRuleEnabled(profile, "CQ-COM-001")).toBe(true);
    expect(isRuleEnabled(profile, "CQ-XXX-999")).toBe(false);
  });
});

describe("resolveProfile overrides", () => {
  it("applies a per-rule on/off override", () => {
    const profile = resolveProfile(
      config({ rules: { "CQ-COM-001": "on", "CQ-DST-001": "on", "CQ-COM-002": "off" } }),
    );
    expect(profile.rules["CQ-COM-001"]).toBe("on");
    expect(profile.rules["CQ-DST-001"]).toBe("on");
    expect(profile.rules["CQ-COM-002"]).toBe("off");
    expect(isRuleEnabled(profile, "CQ-COM-001")).toBe(true);
    expect(isRuleEnabled(profile, "CQ-DST-001")).toBe(true);
    expect(isRuleEnabled(profile, "CQ-COM-002")).toBe(false);
  });

  it("forces every rule of a disabled surface off", () => {
    const profile = resolveProfile(
      config({
        surfaces: { ...defaultContentQualityConfig.surfaces, comment: "off" },
        rules: { "CQ-COM-001": "on" },
      }),
    );
    expect(profile.surfaces).not.toContain("comment");
    for (const rule of RULES.filter((entry) => entry.surface === "comment")) {
      expect(profile.rules[rule.id], rule.id).toBe("off");
      expect(isRuleEnabled(profile, rule.id)).toBe(false);
    }
    expect(profile.rules["CQ-DST-001"]).toBe("on");
  });

  it("ignores unknown rule ids and invalid override values (including legacy note/review)", () => {
    const profile = resolveProfile(
      config({
        rules: {
          "CQ-XXX-999": "on",
          "CQ-COM-001": "loud" as ContentQualityConfig["rules"][string],
          "CQ-COM-002": "note" as ContentQualityConfig["rules"][string],
          "CQ-COM-003": "review" as ContentQualityConfig["rules"][string],
        },
      }),
    );
    expect(profile.rules["CQ-XXX-999"]).toBeUndefined();
    expect(profile.rules["CQ-COM-001"]).toBe("on");
    expect(profile.rules["CQ-COM-002"]).toBe("on");
    expect(profile.rules["CQ-COM-003"]).toBe("on");
  });

  it("merges exclusions with the built-ins and deduplicates", () => {
    const profile = resolveProfile(
      config({
        exclusions: [
          "docs/generated/**",
          DEFAULT_EXCLUDED_PATH_GLOBS[0] as string,
          "docs/generated/**",
        ],
      }),
    );
    expect(profile.exclusions).toEqual([...DEFAULT_EXCLUDED_PATH_GLOBS, "docs/generated/**"]);
  });

  it("passes terminology and budgets through without aliasing the input", () => {
    const input = config({
      terminology: { Delete: ["Remove"] },
      maxFindingsPerToolCall: 5,
      maxFindingsPerSession: 20,
      maxContentBytesPerCall: 8192,
    });
    const profile = resolveProfile(input);
    expect(profile.terminology).toEqual({ Delete: ["Remove"] });
    expect(profile.maxFindingsPerToolCall).toBe(5);
    expect(profile.maxFindingsPerSession).toBe(20);
    expect(profile.maxContentBytesPerCall).toBe(8192);
    profile.terminology["Delete"]?.push("Erase");
    expect(input.terminology["Delete"]).toEqual(["Remove"]);
  });

  it("disables every rule when the module is disabled", () => {
    const profile = resolveProfile(config({ enabled: false }));
    expect(profile.enabled).toBe(false);
    expect(isRuleEnabled(profile, "CQ-COM-001")).toBe(false);
  });
});

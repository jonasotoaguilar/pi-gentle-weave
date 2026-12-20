import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../../lib/config-host.ts";
import { isRuleEnabled, resolveProfile } from "../../../lib/content-quality/policy/profile.ts";

describe("contentQuality config regressions", () => {
  it("S11: passes a documented positive byte budget through config and profile", () => {
    const { contentQuality } = resolveConfig({
      piWorkspaces: { contentQuality: { maxContentBytesPerCall: 1_000_001 } },
    });
    expect([
      contentQuality.maxContentBytesPerCall,
      resolveProfile(contentQuality).maxContentBytesPerCall,
    ]).toEqual([1_000_001, 1_000_001]);
  });

  it("S13: ignores rule IDs that are inherited object names", () => {
    const { contentQuality } = resolveConfig({
      piWorkspaces: { contentQuality: { rules: { constructor: "note" } } },
    });
    const profile = resolveProfile(contentQuality);
    expect([
      Object.hasOwn(contentQuality.rules, "constructor"),
      Object.hasOwn(profile.rules, "constructor"),
      isRuleEnabled(profile, "constructor"),
    ]).toEqual([false, false, false]);
  });
});

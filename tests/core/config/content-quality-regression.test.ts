import { expect, it } from "vitest";
import { resolveConfig } from "../../../lib/config-host.ts";
import {
  defaultContentQualityConfig,
  isRuleEnabled,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const layer = (contentQuality: unknown) => ({ piWorkspaces: { contentQuality } });
const byteBudget = (maxContentBytesPerCall: unknown) => layer({ maxContentBytesPerCall });
const budgets = (...layers: unknown[]) => {
  const { contentQuality } = resolveConfig(...layers);
  return [
    contentQuality.maxContentBytesPerCall,
    resolveProfile(contentQuality).maxContentBytesPerCall,
  ];
};

it("S11: accepts small and large positive integer byte budgets in both layers", () => {
  expect([1, 1_000_001, 25_000_000].map((n) => budgets(byteBudget(n)))).toEqual([
    [1, 1],
    [1_000_001, 1_000_001],
    [25_000_000, 25_000_000],
  ]);
  expect(budgets(byteBudget(1), byteBudget(25_000_000))).toEqual([25_000_000, 25_000_000]);
});

it("S11: rejects invalid byte budgets at each layer and at the profile boundary", () => {
  for (const invalid of [0, -1, 1.5, "90000", null, true]) {
    expect(budgets(byteBudget(invalid))).toEqual([65536, 65536]);
    expect(budgets(byteBudget(90000), byteBudget(invalid))).toEqual([90000, 90000]);
    const malformed = {
      ...defaultContentQualityConfig,
      ...JSON.parse(JSON.stringify({ maxContentBytesPerCall: invalid })),
    };
    expect(resolveProfile(malformed).maxContentBytesPerCall).toBe(65536);
  }
});

it("S13: ignores all inherited names supplied as own JSON rule keys", () => {
  const rules = JSON.parse(
    '{"constructor":"on","toString":"on","__proto__":"on","hasOwnProperty":"on"}',
  );
  const { contentQuality } = resolveConfig(layer({ rules }));
  const resolved = resolveProfile(contentQuality);
  const direct = resolveProfile({ ...defaultContentQualityConfig, rules });
  expect(
    Object.keys(rules).map((id) => [
      Object.hasOwn(contentQuality.rules, id),
      Object.hasOwn(resolved.rules, id),
      isRuleEnabled(resolved, id),
      Object.hasOwn(direct.rules, id),
      isRuleEnabled(direct, id),
    ]),
  ).toEqual(Array.from({ length: 4 }, () => [false, false, false, false, false]));
});

it("S13: ignores a noncatalog ID and invalid levels without erasing a valid lower override", () => {
  const rules = {
    "CQ-XXX-999": "on",
    "CQ-COM-001": "loud",
    "CQ-COM-003": "note",
    "CQ-DST-001": "review",
  };
  const { contentQuality } = resolveConfig(
    layer({ rules: { "CQ-COM-001": "on" } }),
    layer({ rules }),
  );
  const profile = resolveProfile(contentQuality);
  expect(contentQuality.rules).toEqual({ "CQ-COM-001": "on" });
  expect(profile.rules["CQ-COM-001"]).toBe("on");
  expect(Object.hasOwn(profile.rules, "CQ-XXX-999")).toBe(false);
  expect(isRuleEnabled(profile, "CQ-XXX-999")).toBe(false);
});

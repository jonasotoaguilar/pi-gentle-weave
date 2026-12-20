import { describe, expect, it } from "vitest";
import { pickLabel } from "../../../lib/chained-pr/labels.ts";

describe("pickLabel", () => {
  it("feat: type:feature beats feature beats type:feat beats feat", () => {
    const all = ["feat", "type:feat", "feature", "type:feature", "bug"];
    expect(pickLabel({ availableLabels: all, type: "feat", breaking: false })).toBe("type:feature");
    expect(pickLabel({ availableLabels: ["feat", "feature"], type: "feat", breaking: false })).toBe(
      "feature",
    );
    expect(
      pickLabel({ availableLabels: ["feat", "type:feat"], type: "feat", breaking: false }),
    ).toBe("type:feat");
    expect(pickLabel({ availableLabels: ["feat"], type: "feat", breaking: false })).toBe("feat");
  });

  it("fix: type:bug beats bug beats type:fix beats fix", () => {
    const all = ["fix", "type:fix", "bug", "type:bug"];
    expect(pickLabel({ availableLabels: all, type: "fix", breaking: false })).toBe("type:bug");
    expect(pickLabel({ availableLabels: ["fix", "bug"], type: "fix", breaking: false })).toBe(
      "bug",
    );
    expect(pickLabel({ availableLabels: ["fix", "type:fix"], type: "fix", breaking: false })).toBe(
      "type:fix",
    );
    expect(pickLabel({ availableLabels: ["fix"], type: "fix", breaking: false })).toBe("fix");
  });

  it("analogous most-specific mapping for the other types", () => {
    expect(
      pickLabel({ availableLabels: ["docs", "documentation"], type: "docs", breaking: false }),
    ).toBe("documentation");
    expect(
      pickLabel({ availableLabels: ["docs", "type:docs"], type: "docs", breaking: false }),
    ).toBe("type:docs");
    expect(
      pickLabel({ availableLabels: ["chore", "type:chore"], type: "chore", breaking: false }),
    ).toBe("type:chore");
    expect(
      pickLabel({
        availableLabels: ["refactor", "type:refactor"],
        type: "refactor",
        breaking: false,
      }),
    ).toBe("type:refactor");
    expect(
      pickLabel({ availableLabels: ["perf", "performance"], type: "perf", breaking: false }),
    ).toBe("performance");
    expect(
      pickLabel({ availableLabels: ["test", "type:test"], type: "test", breaking: false }),
    ).toBe("type:test");
    expect(pickLabel({ availableLabels: ["ci", "type:ci"], type: "ci", breaking: false })).toBe(
      "type:ci",
    );
    expect(
      pickLabel({ availableLabels: ["build", "type:build"], type: "build", breaking: false }),
    ).toBe("type:build");
    expect(
      pickLabel({ availableLabels: ["style", "type:style"], type: "style", breaking: false }),
    ).toBe("type:style");
    expect(
      pickLabel({ availableLabels: ["revert", "type:revert"], type: "revert", breaking: false }),
    ).toBe("type:revert");
  });

  it("breaking candidates win, with fallback to the type mapping", () => {
    const all = [
      "type:feature",
      "breaking",
      "type:breaking",
      "breaking-change",
      "type:breaking-change",
    ];
    expect(pickLabel({ availableLabels: all, type: "feat", breaking: true })).toBe(
      "type:breaking-change",
    );
    expect(
      pickLabel({ availableLabels: ["type:feature", "breaking"], type: "feat", breaking: true }),
    ).toBe("breaking");
    expect(
      pickLabel({ availableLabels: ["type:feature", "feat"], type: "feat", breaking: true }),
    ).toBe("type:feature");
    // non-breaking never picks a breaking label
    expect(
      pickLabel({ availableLabels: ["breaking", "feat"], type: "feat", breaking: false }),
    ).toBe("feat");
  });

  it("returns at most one label and null when nothing matches; never invents labels", () => {
    expect(pickLabel({ availableLabels: ["unrelated"], type: "feat", breaking: false })).toBeNull();
    expect(pickLabel({ availableLabels: [], type: "feat", breaking: true })).toBeNull();
    const picked = pickLabel({
      availableLabels: ["feat", "feature", "type:feature"],
      type: "feat",
      breaking: false,
    });
    expect(Array.isArray(picked)).toBe(false);
  });

  it("uses issue labels only as a hint when repo labels have no match", () => {
    // repo has a match -> issue hint ignored even if more specific there
    expect(
      pickLabel({
        availableLabels: ["feat"],
        type: "feat",
        breaking: false,
        issueLabels: ["type:feature"],
      }),
    ).toBe("feat");
    // repo has no match -> issue hint may supply the label
    expect(
      pickLabel({
        availableLabels: ["unrelated"],
        type: "feat",
        breaking: false,
        issueLabels: ["feature"],
      }),
    ).toBe("feature");
    // repo empty, issue has breaking label for a breaking commit
    expect(
      pickLabel({
        availableLabels: [],
        type: "fix",
        breaking: true,
        issueLabels: ["breaking-change"],
      }),
    ).toBe("breaking-change");
  });

  it("maps to GitHub default labels: feat/perf -> enhancement, fix -> bug, docs -> documentation", () => {
    expect(pickLabel({ availableLabels: ["enhancement"], type: "feat", breaking: false })).toBe(
      "enhancement",
    );
    expect(pickLabel({ availableLabels: ["enhancement"], type: "perf", breaking: false })).toBe(
      "enhancement",
    );
    expect(pickLabel({ availableLabels: ["bug"], type: "fix", breaking: false })).toBe("bug");
    expect(pickLabel({ availableLabels: ["documentation"], type: "docs", breaking: false })).toBe(
      "documentation",
    );
    // Existing precedence stays: specific candidates win over the default-label fallback.
    expect(
      pickLabel({ availableLabels: ["feat", "enhancement"], type: "feat", breaking: false }),
    ).toBe("feat");
    expect(
      pickLabel({ availableLabels: ["performance", "enhancement"], type: "perf", breaking: false }),
    ).toBe("performance");
    expect(pickLabel({ availableLabels: ["ENHANCEMENT"], type: "feat", breaking: false })).toBe(
      "ENHANCEMENT",
    );
  });

  it("matches repo labels case-insensitively but returns the repo spelling", () => {
    expect(pickLabel({ availableLabels: ["Type:Feature"], type: "feat", breaking: false })).toBe(
      "Type:Feature",
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  CONVENTIONAL_BRANCH_TYPES,
  inferOddBranchType,
  oddBranchName,
} from "../../../lib/naming/index.ts";

const BRANCH_RE = new RegExp(`^(${CONVENTIONAL_BRANCH_TYPES.join("|")})/[a-z0-9._-]+$`);

describe("inferOddBranchType", () => {
  it("defaults to feat when no title, heading or stem names another type", () => {
    expect(inferOddBranchType({ title: "My Cool Feature!" })).toBe("feat");
    expect(inferOddBranchType({ path: "odd/tasks/plain-thing.md" })).toBe("feat");
    expect(inferOddBranchType({ slug: "panel-row-consistency" })).toBe("feat");
    expect(inferOddBranchType({})).toBe("feat");
  });

  it("honours an explicit conventional prefix in the title", () => {
    expect(inferOddBranchType({ title: "fix: repair login" })).toBe("fix");
    expect(inferOddBranchType({ title: "feat(api): add token" })).toBe("feat");
    expect(inferOddBranchType({ title: "docs!: rewrite guide" })).toBe("docs");
    expect(inferOddBranchType({ title: "refactor(parser): split" })).toBe("refactor");
  });

  it("detects types from title keywords, including Spanish fix words", () => {
    expect(inferOddBranchType({ title: "Fix login crash" })).toBe("fix");
    expect(inferOddBranchType({ title: "Login bug on retry" })).toBe("fix");
    expect(inferOddBranchType({ title: "Corregir falla de pago" })).toBe("fix");
    expect(inferOddBranchType({ title: "Update documentation" })).toBe("docs");
    expect(inferOddBranchType({ title: "Improve performance" })).toBe("perf");
    expect(inferOddBranchType({ title: "Refactor parser" })).toBe("refactor");
    expect(inferOddBranchType({ title: "Add tests for retry" })).toBe("test");
    expect(inferOddBranchType({ title: "CI workflow cache" })).toBe("ci");
    expect(inferOddBranchType({ title: "Bump dependencies" })).toBe("build");
    expect(inferOddBranchType({ title: "Format styles" })).toBe("style");
    expect(inferOddBranchType({ title: "Maintenance cleanup" })).toBe("chore");
    expect(inferOddBranchType({ title: "Revert broken change" })).toBe("revert");
  });

  it("uses the first markdown heading when no title is given, ignoring body prose", () => {
    expect(inferOddBranchType({ markdown: "# Fix checkout\n\nDetails\n" })).toBe("fix");
    expect(inferOddBranchType({ markdown: "# My feature\n\nThis fixes a bug in prose.\n" })).toBe(
      "feat",
    );
    // Explicit title wins over the markdown heading.
    expect(inferOddBranchType({ title: "Docs update", markdown: "# Fix checkout\n" })).toBe("docs");
  });

  it("falls back to the file stem or slug when the title has no type keyword", () => {
    expect(inferOddBranchType({ title: "Add export", path: "odd/tasks/fix-export.md" })).toBe(
      "fix",
    );
    expect(inferOddBranchType({ title: "Add export", slug: "docs-guide" })).toBe("docs");
  });
});

describe("oddBranchName", () => {
  it("prefixes the ODD slug with the inferred conventional type", () => {
    expect(oddBranchName("my-feature", { title: "Fix login crash" })).toBe("fix/my-feature");
    expect(oddBranchName("plain-thing")).toBe("feat/plain-thing");
    expect(oddBranchName("my-feature", { title: "My Cool Feature!" })).toBe("feat/my-feature");
  });

  it("always matches the conventional branch pattern", () => {
    for (const slug of ["my-feature", "video-stills-reference", "panel.v2"]) {
      expect(oddBranchName(slug, { title: "Fix crash" })).toMatch(BRANCH_RE);
      expect(oddBranchName(slug)).toMatch(BRANCH_RE);
    }
    expect(oddBranchName("")).toBe("feat/workspace");
  });
});

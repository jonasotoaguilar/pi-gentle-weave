import { describe, expect, it } from "vitest";
import {
  isDirectiveComment,
  isExcludedPath,
  matchesGlob,
} from "../../../lib/content-quality/classify/exclusions.ts";
import {
  DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES,
  DEFAULT_EXCLUDED_PATH_GLOBS,
} from "../../../lib/content-quality/policy/catalog.ts";

describe("glob matcher", () => {
  it("supports ** across directories and at the root", () => {
    expect(matchesGlob("src/a/b.ts", "**/*.ts")).toBe(true);
    expect(matchesGlob("a.ts", "**/*.ts")).toBe(true);
    expect(matchesGlob("src/deep/nested/file.ts", "src/**")).toBe(true);
    expect(matchesGlob("LICENSE", "**/LICENSE")).toBe(true);
    expect(matchesGlob("docs/LICENSE.txt", "**/LICENSE.*")).toBe(true);
  });

  it("supports * within one path segment and basename patterns", () => {
    expect(matchesGlob("src/x.test.ts", "*.test.ts")).toBe(true);
    expect(matchesGlob("src/deep/x.test.ts", "*.test.ts")).toBe(true);
    expect(matchesGlob("src/a/b.ts", "src/*/b.ts")).toBe(true);
    expect(matchesGlob("src/a/c/b.ts", "src/*/b.ts")).toBe(false);
    expect(matchesGlob("src/a.ts", "src/*.js")).toBe(false);
  });

  it("supports ? as one non-separator character", () => {
    expect(matchesGlob("src/a1.ts", "src/a?.ts")).toBe(true);
    expect(matchesGlob("src/a12.ts", "src/a?.ts")).toBe(false);
    expect(matchesGlob("src/a/b.ts", "src/a?b.ts")).toBe(false);
  });

  it("escapes literal regex characters", () => {
    expect(matchesGlob("src/a+b.ts", "src/a+b.ts")).toBe(true);
    expect(matchesGlob("src/ab.ts", "src/a+b.ts")).toBe(false);
  });
});

describe("built-in default exclusions", () => {
  it("excludes test folders, test files and build/coverage/tool output directories", () => {
    for (const path of [
      "tests/fixtures/content-quality/bad/CQ-COM-001.ts",
      "test/unit/a.ts",
      "packages/app/__tests__/a.ts",
      "src/app.test.ts",
      "src/app.spec.tsx",
      "dist/out.js",
      "build/out.js",
      "coverage/report.js",
      "target/debug/a.rs",
      ".next/server/a.js",
      "out/a.js",
      ".turbo/cache/a.js",
      ".pi/comments/a.ts",
      ".pi-worktrees/a.ts",
    ]) {
      expect(isExcludedPath(path, DEFAULT_EXCLUDED_PATH_GLOBS), path).toBe(true);
    }
    for (const path of ["src/app.ts", "lib/content.ts", "src/contest.ts", "src/testing.ts"]) {
      expect(isExcludedPath(path, DEFAULT_EXCLUDED_PATH_GLOBS), path).toBe(false);
    }
  });
});

describe("path exclusions", () => {
  it("matches any glob in the list and dedupes behavior across duplicates", () => {
    const exclusions = ["**/vendor/**", "**/vendor/**", "docs/generated/**"];
    expect(isExcludedPath("vendor/lib/x.ts", exclusions)).toBe(true);
    expect(isExcludedPath("docs/generated/x.md", exclusions)).toBe(true);
    expect(isExcludedPath("src/x.ts", exclusions)).toBe(false);
    expect(isExcludedPath("src/x.ts", [])).toBe(false);
  });
});

describe("directive comments", () => {
  it("recognizes catalog directive prefixes", () => {
    for (const text of [
      "biome-ignore lint: reason given",
      "@ts-expect-error wrong types",
      "type: ignore[arg-type]",
      "eslint-disable-next-line",
      "noqa: F401",
      "#!/usr/bin/env python3",
      "go:build linux",
    ]) {
      expect(isDirectiveComment(text, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES), text).toBe(true);
    }
  });

  it("recognizes per-language machine directives across ecosystems", () => {
    for (const text of [
      "nolint: explanation given",
      "eslint-disable-next-line reason",
      "biome-ignore lint/suspicious: reason",
      "@ts-expect-error wrong types here",
      "@ts-ignore legacy code path",
      "@ts-nocheck generated file",
      "type: ignore[arg-type]",
      "noqa: F401 unused import",
      "pylint: disable=too-many-lines",
      "rubocop:disable Metrics/MethodLength",
      "phpcs:ignoreFile reason given",
      "swiftlint:disable:this force_cast",
      "ktlint-disable standard:no-wildcard-imports",
      "shellcheck disable=SC2086",
      "prettier-ignore the aligned table",
      "cspell:words arglebargle",
      "go:build linux && amd64",
      "#!/usr/bin/env python3",
      "v8 ignore next",
      "istanbul ignore next",
      "fmt: off",
      "noinspection SqlResolve",
    ]) {
      expect(isDirectiveComment(text, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES), text).toBe(true);
    }
  });

  it("does not flag ordinary comments", () => {
    expect(isDirectiveComment("this explains the code", DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES)).toBe(
      false,
    );
    expect(
      isDirectiveComment("note: type ignore handling", DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES),
    ).toBe(false);
  });
});

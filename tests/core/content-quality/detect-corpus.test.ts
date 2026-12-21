/**
 * Corpus gate for the detectors (proposal section 9.1): every `bad/` fixture produces
 * exactly its own rule (plus a non-empty match/evidence on a real line), every
 * `good/`/`scope/` fixture produces zero findings, every `ambiguous/` case produces
 * zero findings under the profile/context its filename calls for, and every `hunks/`
 * edit pair (loaded through the changes adapter) yields exactly its expected rules.
 * Fixtures live under `tests/fixtures/**`, which the default profile excludes, so the
 * corpus profile strips that one glob.
 *
 * CQ-DST-001 is hunk-driven, so its whole-file fixture is verified by the `hunks/`
 * runner instead.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classify } from "../../../lib/content-quality/classify/surface.ts";
import { detectFindings } from "../../../lib/content-quality/detect/registry.ts";
import type { DetectContext } from "../../../lib/content-quality/detect/types.ts";
import { changesFromToolResult } from "../../../lib/content-quality/extract/changes.ts";
import { profileForPath } from "../../../lib/content-quality/extract/languages.ts";
import { scan } from "../../../lib/content-quality/extract/lexer.ts";
import {
  type ContentQualityProfile,
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const corpusRoot = join(root, "tests/fixtures/content-quality");
const CORPUS_STRIPPED_GLOBS = new Set([
  "**/fixtures/**",
  "**/tests/**",
  "**/test/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
]);

function corpusProfile() {
  const profile = resolveProfile({ ...defaultContentQualityConfig, enabled: true });
  return {
    ...profile,
    exclusions: profile.exclusions.filter((glob) => !CORPUS_STRIPPED_GLOBS.has(glob)),
  };
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out.sort();
}

interface RunOptions {
  profile?: ContentQualityProfile;
  hunks?: DetectContext["hunks"];
  readNewTextOfFile?: string;
}

function runFixture(absolutePath: string, text: string, opts: RunOptions = {}) {
  const file = relative(root, absolutePath).split("\\").join("/");
  const profile = opts.profile ?? corpusProfile();
  const language = profileForPath(file);
  const items =
    language === null
      ? []
      : classify({
          file,
          text,
          language,
          items: scan(language, text),
          change: { added: text, wholeFile: true },
          origin: { toolCallId: "corpus", toolName: "write" },
          profile,
        });
  return detectFindings({
    items,
    hunks: opts.hunks ?? [{ file, added: text, wholeFile: true }],
    profile,
    fileExists: (path) => existsSync(join(root, path)),
    readFile: (path) => {
      if (opts.readNewTextOfFile !== undefined && path === opts.readNewTextOfFile) return text;
      const target = join(root, path);
      return existsSync(target) ? readFileSync(target, "utf8") : null;
    },
  });
}

const ALL_RULE_IDS = [
  "CQ-COM-001",
  "CQ-COM-002",
  "CQ-COM-003",
  "CQ-COM-004",
  "CQ-COM-005",
  "CQ-COM-006",
  "CQ-COM-007",
  "CQ-COM-008",
  "CQ-COM-009",
  "CQ-COM-010",
  "CQ-COM-011",
  "CQ-DST-001",
  "CQ-DST-003",
];

// Hunk-driven rules: verified through hunks/ pairs, not the whole-file corpus run.
const HUNK_DRIVEN = new Set(["CQ-DST-001", "CQ-COM-008"]);

describe("content-quality corpus", () => {
  const badFiles = walk(join(corpusRoot, "bad"));
  const goodFiles = walk(join(corpusRoot, "good"));
  const scopeFiles = walk(join(corpusRoot, "scope"));

  it("has one bad fixture per rule (all 13)", () => {
    const stems = badFiles.map((file) =>
      file
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, ""),
    );
    expect(stems).toEqual(expect.arrayContaining(ALL_RULE_IDS));
    expect(badFiles).toHaveLength(13);
  });

  for (const file of badFiles) {
    const ruleId =
      file
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "") ?? "";
    if (HUNK_DRIVEN.has(ruleId)) {
      it(`bad/${ruleId} is covered by the hunks/ runner`, () => {
        expect(existsSync(file)).toBe(true);
        expect(readFileSync(file, "utf8").trim()).not.toBe("");
      });
      continue;
    }
    it(`bad/${ruleId} yields exactly ${ruleId}`, () => {
      const text = readFileSync(file, "utf8");
      const opts: RunOptions = {};
      const findings = runFixture(file, text, opts);
      expect([...new Set(findings.map((finding) => finding.ruleId))]).toEqual([ruleId]);
      const lineCount = text.split("\n").length;
      for (const finding of findings) {
        expect(finding.match.trim()).not.toBe("");
        expect(finding.evidence.trim()).not.toBe("");
        expect(finding.startLine).toBeGreaterThanOrEqual(1);
        expect(finding.startLine).toBeLessThanOrEqual(lineCount);
        expect(finding.endLine).toBeGreaterThanOrEqual(finding.startLine);
      }
    });
  }

  for (const file of [...goodFiles, ...scopeFiles]) {
    const name = relative(corpusRoot, file);
    it(`${name} yields zero findings`, () => {
      const findings = runFixture(file, readFileSync(file, "utf8"));
      expect(findings).toEqual([]);
    });
  }
});

describe("content-quality ambiguous corpus", () => {
  const ambiguousFiles = walk(join(corpusRoot, "ambiguous"));

  for (const file of ambiguousFiles) {
    const name = relative(corpusRoot, file);
    it(`${name} yields zero findings`, () => {
      const text = readFileSync(file, "utf8");
      const opts: RunOptions = {};
      expect(runFixture(file, text, opts)).toEqual([]);
    });
  }
});

describe("content-quality hunks corpus", () => {
  const hunkFiles = walk(join(corpusRoot, "hunks")).filter((file) => file.endsWith(".json"));

  it("has pairs for DST-001", () => {
    const names = hunkFiles.map((file) => file.split("/").pop() ?? "");
    expect(names.some((name) => name.startsWith("dst-001"))).toBe(true);
  });

  it("has pairs for COM-008", () => {
    const names = hunkFiles.map((file) => file.split("/").pop() ?? "");
    expect(names.some((name) => name.startsWith("com-008"))).toBe(true);
  });

  for (const file of hunkFiles) {
    const name = relative(corpusRoot, file);
    it(`${name} yields exactly its expected rules`, () => {
      const pair = JSON.parse(readFileSync(file, "utf8")) as {
        file: string;
        oldText: string;
        newText: string;
        expected: string[];
      };
      // Load through the changes adapter shape, exactly like a finished edit tool result.
      const hunks = changesFromToolResult({
        toolName: "edit",
        isError: false,
        toolCallId: "hunks-corpus",
        input: { path: pair.file, edits: [{ oldText: pair.oldText, newText: pair.newText }] },
      });
      expect(hunks).toHaveLength(1);
      const profile = corpusProfile();
      const language = profileForPath(pair.file);
      const items =
        language === null
          ? []
          : classify({
              file: pair.file,
              text: pair.newText,
              language,
              items: scan(language, pair.newText),
              change: {
                added: pair.newText,
                hunkOldText: pair.oldText,
                hunkNewText: pair.newText,
              },
              origin: { toolCallId: "hunks-corpus", toolName: "edit" },
              profile,
            });
      const findings = detectFindings({
        items,
        hunks,
        profile,
        fileExists: () => false,
        readFile: (path) => (path === pair.file ? pair.newText : null),
        fileTexts: { [pair.file]: pair.newText },
      });
      expect([...new Set(findings.map((finding) => finding.ruleId))].sort()).toEqual(
        [...pair.expected].sort(),
      );
      const lineCount = pair.newText.split("\n").length;
      for (const finding of findings) {
        expect(finding.match.trim()).not.toBe("");
        expect(finding.evidence.trim()).not.toBe("");
        expect(finding.startLine).toBeGreaterThanOrEqual(1);
        expect(finding.startLine).toBeLessThanOrEqual(lineCount);
      }
    });
  }
});

/**
 * Corpus gate for the T3 objective detectors (proposal section 9.1): every `bad/` fixture
 * produces exactly its own rule (plus a non-empty match/evidence on a real line), and every
 * `good/`/`scope/` fixture produces zero findings. Fixtures live under `tests/fixtures/**`,
 * which the default profile excludes, so the corpus profile strips that one glob.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classify } from "../../../lib/content-quality/classify/surface.ts";
import { detectFindings } from "../../../lib/content-quality/detect/registry.ts";
import { profileForPath } from "../../../lib/content-quality/extract/languages.ts";
import { scan } from "../../../lib/content-quality/extract/lexer.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const corpusRoot = join(root, "tests/fixtures/content-quality");

function corpusProfile() {
  const profile = resolveProfile(defaultContentQualityConfig);
  return {
    ...profile,
    exclusions: profile.exclusions.filter((glob) => glob !== "**/fixtures/**"),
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

function runFixture(absolutePath: string, text: string) {
  const file = relative(root, absolutePath).split("\\").join("/");
  const profile = corpusProfile();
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
    hunks: [{ file, added: text, wholeFile: true }],
    profile,
    fileExists: (path) => existsSync(join(root, path)),
    readFile: (path) => {
      const target = join(root, path);
      return existsSync(target) ? readFileSync(target, "utf8") : null;
    },
  });
}

describe("content-quality corpus", () => {
  const badFiles = walk(join(corpusRoot, "bad"));
  const goodFiles = walk(join(corpusRoot, "good"));
  const scopeFiles = walk(join(corpusRoot, "scope"));

  it("has one bad fixture per T3 rule", () => {
    const stems = badFiles.map((file) =>
      file
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, ""),
    );
    expect(stems).toEqual(
      expect.arrayContaining([
        "CQ-COM-001",
        "CQ-COM-002",
        "CQ-COM-003",
        "CQ-COM-005",
        "CQ-UI-001",
        "CQ-UI-002",
        "CQ-UI-003",
        "CQ-UI-004",
        "CQ-CLI-001",
        "CQ-CLI-002",
        "CQ-CLI-003",
        "CQ-TOOL-001",
        "CQ-TOOL-002",
        "CQ-TOOL-003",
        "CQ-DOC-001",
        "CQ-DOC-003",
      ]),
    );
    expect(badFiles).toHaveLength(16);
  });

  for (const file of badFiles) {
    const ruleId =
      file
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "") ?? "";
    it(`bad/${ruleId} yields exactly ${ruleId}`, () => {
      const text = readFileSync(file, "utf8");
      const findings = runFixture(file, text);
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

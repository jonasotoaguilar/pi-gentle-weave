/**
 * Corpus gate for the detectors (proposal section 9.1): every `bad/` fixture produces
 * exactly its own rule (plus a non-empty match/evidence on a real line), every
 * `good/`/`scope/` fixture produces zero findings, every `ambiguous/` case produces
 * zero findings under the profile/context its filename calls for, and every `hunks/`
 * edit pair (loaded through the changes adapter) yields exactly its expected rules.
 * Fixtures live under `tests/fixtures/**`, which the default profile excludes, so the
 * corpus profile strips that one glob.
 *
 * Special bad fixtures: preference rules (CQ-UI-005/006) run under a profile that
 * enables them (and must yield zero under the default profile); CQ-DOC-002 receives
 * the peer doc from `peers/` as `otherDocs`; CQ-DST-001 and CQ-DOC-004 are hunk-driven,
 * so their whole-file fixtures are verified by the `hunks/` runner instead.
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
  type ContentQualityConfig,
  type ContentQualityProfile,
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

function enabledProfile(patch: Partial<ContentQualityConfig>): ContentQualityProfile {
  const profile = resolveProfile({ ...defaultContentQualityConfig, ...patch });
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

interface RunOptions {
  profile?: ContentQualityProfile;
  otherDocs?: DetectContext["otherDocs"];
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
    ...(opts.otherDocs !== undefined ? { otherDocs: opts.otherDocs } : {}),
  });
}

function peerDoc(relativePath: string): { file: string; text: string } {
  return {
    file: `tests/fixtures/content-quality/${relativePath}`,
    text: readFileSync(join(corpusRoot, relativePath), "utf8"),
  };
}

const ALL_RULE_IDS = [
  "CQ-COM-001",
  "CQ-COM-002",
  "CQ-COM-003",
  "CQ-COM-004",
  "CQ-COM-005",
  "CQ-COM-006",
  "CQ-COM-007",
  "CQ-DST-001",
  "CQ-DST-002",
  "CQ-DST-003",
  "CQ-UI-001",
  "CQ-UI-002",
  "CQ-UI-003",
  "CQ-UI-004",
  "CQ-UI-005",
  "CQ-UI-006",
  "CQ-CLI-001",
  "CQ-CLI-002",
  "CQ-CLI-003",
  "CQ-TOOL-001",
  "CQ-TOOL-002",
  "CQ-TOOL-003",
  "CQ-DOC-001",
  "CQ-DOC-002",
  "CQ-DOC-003",
  "CQ-DOC-004",
];

// Hunk-driven rules: verified through hunks/ pairs, not the whole-file corpus run.
const HUNK_DRIVEN = new Set(["CQ-DST-001", "CQ-DOC-004"]);

describe("content-quality corpus", () => {
  const badFiles = walk(join(corpusRoot, "bad"));
  const goodFiles = walk(join(corpusRoot, "good"));
  const scopeFiles = walk(join(corpusRoot, "scope"));

  it("has one bad fixture per rule (all 26)", () => {
    const stems = badFiles.map((file) =>
      file
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, ""),
    );
    expect(stems).toEqual(expect.arrayContaining(ALL_RULE_IDS));
    expect(badFiles).toHaveLength(26);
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
      let opts: RunOptions = {};
      if (ruleId === "CQ-UI-005") {
        // Preference rules stay off by default: the default profile must stay silent.
        expect(runFixture(file, text)).toEqual([]);
        opts = {
          profile: enabledProfile({
            rules: { "CQ-UI-005": "review" },
            terminology: { "Sign in": ["Log in"] },
          }),
        };
      } else if (ruleId === "CQ-UI-006") {
        expect(runFixture(file, text)).toEqual([]);
        opts = { profile: enabledProfile({ rules: { "CQ-UI-006": "review" } }) };
      } else if (ruleId === "CQ-DOC-002") {
        opts = { otherDocs: [peerDoc("peers/doc-002-peer.md")] };
      }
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
  const ambiguousFiles = walk(join(corpusRoot, "ambiguous")).filter(
    (file) => !file.endsWith(".peer.md"),
  );

  for (const file of ambiguousFiles) {
    const name = relative(corpusRoot, file);
    it(`${name} yields zero findings`, () => {
      const text = readFileSync(file, "utf8");
      let opts: RunOptions = {};
      if (name.includes("ui-006")) {
        opts = { profile: enabledProfile({ rules: { "CQ-UI-006": "review" } }) };
      } else if (name.includes("doc-002")) {
        opts = { otherDocs: [peerDoc("ambiguous/doc-002-unrelated.peer.md")] };
      }
      expect(runFixture(file, text, opts)).toEqual([]);
    });
  }
});

describe("content-quality hunks corpus", () => {
  const hunkFiles = walk(join(corpusRoot, "hunks")).filter((file) => file.endsWith(".json"));

  it("has pairs for DST-001 and DOC-004", () => {
    const names = hunkFiles.map((file) => file.split("/").pop() ?? "");
    expect(names.some((name) => name.startsWith("dst-001"))).toBe(true);
    expect(names.some((name) => name.startsWith("doc-004"))).toBe(true);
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

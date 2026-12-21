import { describe, expect, it } from "vitest";
import {
  com002Detector,
  com003Detector,
  com005Detector,
} from "../../../lib/content-quality/detect/lexical.ts";
import type { DetectContext, Detector } from "../../../lib/content-quality/detect/types.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const profile = resolveProfile({ ...defaultContentQualityConfig, enabled: true });

function item(
  surface: ContentItem["surface"],
  text: string,
  extra: Partial<ContentItem> = {},
): ContentItem {
  return {
    surface,
    subtype: extra.subtype ?? "test",
    text,
    normalized: text.toLowerCase(),
    location: extra.location ?? { file: "a.ts", startLine: 1, endLine: 1 },
    context: extra.context ?? {},
    change: { added: text },
    origin: { toolCallId: "c1", toolName: "write" },
    confidence: "structural",
    ...(extra.subtype !== undefined || extra.location !== undefined || extra.context !== undefined
      ? {}
      : {}),
  };
}

function run(detector: Detector, items: ContentItem[], hunks: DetectContext["hunks"] = []) {
  return detector.detect({
    items,
    hunks,
    profile,
    fileExists: () => false,
  });
}

describe("CQ-COM-002 banner / attribution", () => {
  it("flags a banner separator and an author tag", () => {
    const findings = run(com002Detector, [
      item("comment", "----------------------------------------"),
      item("comment", "Author: Jane Doe"),
      item("comment", "@author jane"),
    ]);
    expect(findings.map((f) => f.match)).toEqual([
      "----------------------------------------",
      "Author: Jane Doe",
      "@author jane",
    ]);
    expect(findings[0]?.evidence).toContain("banner separator");
    expect(findings[1]?.evidence).toContain("author attribution");
  });

  it("flags only attributions with a person-like target (name, handle, email, or date)", () => {
    const findings = run(com002Detector, [
      item("comment", "Added by Jane Doe"),
      item("comment", "Created by Jane Doe"),
      item("comment", "Created by @jane_doe"),
      item("comment", "Added by jane@acme.com"),
      item("comment", "by Jane Doe \u2014 2024-01-01"),
    ]);
    expect(findings.map((f) => f.match)).toEqual([
      "Added by Jane Doe",
      "Created by Jane Doe",
      "Created by @jane_doe",
      "Added by jane@acme.com",
      "by Jane Doe \u2014 2024-01-01",
    ]);
  });

  it("does not flag prose " + "`Created by ...`" + " without a person-like target", () => {
    expect(
      run(com002Detector, [
        item("comment", "Created by the agent with retry support."),
        item("comment", "Created by whichever module loads first."),
        item("comment", "Created by `createOrReuseOddWorkspace` for every call."),
        item("comment", "The pool is created by this call when the cache is cold."),
        item("comment", "Added by the loader during startup."),
      ]),
    ).toEqual([]);
  });

  it("does not flag license headers or a short dash run inside prose", () => {
    expect(
      run(com002Detector, [
        item("comment", "Copyright 2024 Acme Corp. Licensed under the MIT License."),
        item("comment", "Use -- as a separator in the middle of a sentence"),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-COM-003 deferred-work markers", () => {
  it("flags uppercase TODO/FIXME/XXX/HACK markers case-sensitively, at a word boundary", () => {
    const findings = run(com003Detector, [
      item("comment", "TODO: handle empty input"),
      item("comment", "FIXME: handle empty input"),
      item("comment", "XXX handle empty input"),
      item("comment", "HACK: handle empty input"),
    ]);
    expect(findings.map((f) => f.match)).toEqual(["TODO", "FIXME", "XXX", "HACK"]);
    expect(findings[0]).toMatchObject({ ruleId: "CQ-COM-003" });
    expect(findings[0]?.evidence).toContain("TODO");
  });

  it("does not flag lowercase marker words or a slash-separated marker vocabulary list", () => {
    expect(
      run(com003Detector, [
        item("comment", "fixme: lowercase prose is not a marker"),
        item("comment", "hack: lowercase prose is not a marker"),
        item("comment", "Maintain a todo list for the ODD status names."),
        item("comment", "The deferred-work vocabulary is TODO/FIXME/XXX/HACK here."),
      ]),
    ).toEqual([]);
  });

  it("flags markers even with an issue reference, ticket key, URL or owner", () => {
    const findings = run(com003Detector, [
      item("comment", "FIXME: see #42 for the details"),
      item("comment", "XXX: tracked as ABC-123 in the backlog"),
      item("comment", "TODO: https://example.com/issues/12"),
      item("comment", "TODO(@jon): migrate the parser"),
    ]);
    expect(findings).toHaveLength(4);
  });

  it("does not flag marker substrings inside other words", () => {
    expect(run(com003Detector, [item("comment", "methodology TODOIST shack")])).toEqual([]);
  });
});

describe("CQ-COM-005 session narration", () => {
  it("flags an opening change verb, a session phrase, and a step reference", () => {
    const a = run(com005Detector, [item("comment", "Changed the parser to reject empty tokens.")]);
    expect(a).toHaveLength(1);
    expect(a[0]?.match).toContain("Changed the parser");
    const b = run(com005Detector, [
      item("comment", "Now that retries exist, callers stay simple."),
    ]);
    expect(b).toHaveLength(1);
    expect(b[0]?.match.toLowerCase()).toContain("now that");
    const c = run(com005Detector, [item("comment", "Keep this ordering (step 2 of the rollout).")]);
    expect(c).toHaveLength(1);
    expect(c[0]?.evidence).toContain("step 2");
  });

  it("flags sentence-start narration after sentence-ending punctuation on an earlier line", () => {
    const findings = run(com005Detector, [
      item("comment", "Retries are capped at three.\nChanged the parser to enforce the cap."),
      item("comment", "We changed the parser to reject empty tokens."),
      item("comment", "It sorts after previously created ids, so callers stay stable."),
      item("comment", "Removed Windows support from the launcher."),
    ]);
    expect(findings).toHaveLength(4);
  });

  it("does not flag change verbs on wrapped continuation lines", () => {
    expect(
      run(com005Detector, [
        item("comment", "The parser was\nchanged the tokens yesterday."),
        item("comment", "The file was modified last.\ncreated is never a candidate."),
        item("comment", "Callers stay simple because\nwe added before it was ready."),
      ]),
    ).toEqual([]);
  });

  it("does not flag modifier or contract uses of a change verb at a sentence start", () => {
    expect(
      run(com005Detector, [
        item("comment", "Removed directory, or null when the workspace is missing."),
        item("comment", "Fixed argv handling for the delegated child."),
        item("comment", "Fixed tool order in the system prompt."),
        item("comment", "Added/deleted line counts are reported in the summary."),
        item("comment", "Deleted between listing and read when the file vanished."),
        item("comment", "Created integration, or null when no host is present."),
        item("comment", "We added before it was ready."),
      ]),
    ).toEqual([]);
  });

  it("does not flag narration inside double-quoted vocabulary or plain scenario labels", () => {
    expect(
      run(com005Detector, [
        item(
          "comment",
          'The vocabulary names "We changed the parser", "step 2", "phase 1", "task 42" and "ODD T3".',
        ),
        item("comment", "Phase 1 (gh stack available): ours hides both superseded skills."),
        item("comment", "Phase 2 (gh stack unavailable): the toggle flips instead."),
      ]),
    ).toEqual([]);
  });

  it("does not flag a session phrase quoted in backticks, but flags the bare phrase", () => {
    expect(
      run(com005Detector, [
        item(
          "comment",
          "Session phrases fire anywhere except inside backticks (a mid-sentence `previously` still fires).",
        ),
      ]),
    ).toEqual([]);
    const bare = run(com005Detector, [
      item("comment", "It sorts after previously created ids, so callers stay stable."),
    ]);
    expect(bare).toHaveLength(1);
    expect(bare[0]?.match.toLowerCase()).toContain("previously");
  });

  it("does not flag timeless phrasing or fixed-point arithmetic", () => {
    expect(
      run(com005Detector, [
        item("comment", "The cache is updated whenever the file changes on disk."),
        item("comment", "Fixed-point arithmetic keeps the rounding deterministic."),
        item("comment", "Retries are capped because the server resets idle connections."),
      ]),
    ).toEqual([]);
  });
});

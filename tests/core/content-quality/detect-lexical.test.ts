import { describe, expect, it } from "vitest";
import {
  com002Detector,
  com003Detector,
  com005Detector,
  com009Detector,
  com010Detector,
  com011Detector,
} from "../../../lib/content-quality/detect/lexical.ts";
import { com004Detector } from "../../../lib/content-quality/detect/relational.ts";
import { com001Detector } from "../../../lib/content-quality/detect/structural.ts";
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

  it("no longer flags an ODD T# reference (CQ-COM-009 owns planning references)", () => {
    expect(
      run(com005Detector, [item("comment", "Enabled under ODD T3 for legacy hosts.")]),
    ).toEqual([]);
    const owned = run(com009Detector, [item("comment", "Enabled under ODD T3 for legacy hosts.")]);
    expect(owned.map((f) => f.match)).toEqual(["ODD T3"]);
    expect(owned[0]).toMatchObject({ ruleId: "CQ-COM-009" });
  });

  it("still flags step/phase/task references after the ODD move", () => {
    expect(
      run(com005Detector, [item("comment", "Keep this ordering (phase 2 of the rollout).")]),
    ).toHaveLength(1);
    expect(
      run(com005Detector, [item("comment", "Keep this ordering (task 7 of the rollout).")]),
    ).toHaveLength(1);
  });

  it("flags change narration with an identifier arrow when a change verb precedes it", () => {
    const findings = run(com005Detector, [
      item("comment", "Renamed parseInput -> parseTokens so callers stay stable."),
      item("comment", "Updated input \u2192 output for the next stage."),
      item("comment", "Changed cacheKey => cache_key format for lookups."),
    ]);
    expect(findings).toHaveLength(3);
    expect(findings[0]?.match).toContain("parseInput -> parseTokens");
    expect(findings[0]?.evidence).toContain("arrow");
  });

  it("does not flag a bare data-flow arrow, a quoted arrow, or a verb far before the arrow", () => {
    expect(
      run(com005Detector, [
        item("comment", "Data flow: input -> parse -> output."),
        item("comment", "The pipeline runs parse -> render on every request."),
        item("comment", 'The vocabulary names "Renamed parseInput -> parseTokens" here.'),
        item("comment", "The flow changed via `parseInput -> parseTokens` for callers."),
        item(
          "comment",
          "The token stream was changed internally before it reaches the rendering stage in the weekly release cycle: parse -> output.",
        ),
      ]),
    ).toEqual([]);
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

describe("CQ-COM-009 planning references", () => {
  it("flags every parenthesised ODD id shape as the whole group", () => {
    const cases: [string, string][] = [
      ["Handle the empty case (S5) before returning.", "(S5)"],
      ["Retry once (T4) when the store is cold.", "(T4)"],
      ["The toggle hides stale rows (I9).", "(I9)"],
      ["The log note is inherited (L2).", "(L2)"],
      ["Both gates apply (S8/S10) here.", "(S8/S10)"],
      ["Both gates apply (S10/S11) here.", "(S10/S11)"],
      ["The figures come from (S1, S5, S7) above.", "(S1, S5, S7)"],
      ["Spaced group ( S5 ) still counts.", "( S5 )"],
    ];
    for (const [text, expected] of cases) {
      const findings = run(com009Detector, [item("comment", text)]);
      expect(
        findings.map((f) => f.match),
        text,
      ).toEqual([expected]);
      expect(findings[0]?.evidence, text).toContain(expected);
    }
  });

  it("flags ODD-prefixed ids anywhere", () => {
    const cases: [string, string][] = [
      ["Enabled under ODD T3 for legacy hosts.", "ODD T3"],
      ["Implements ODD S5 for the empty case.", "ODD S5"],
      ["Tracked as ODD I3 in the plan.", "ODD I3"],
      ["Noted in ODD L2 alongside the gate.", "ODD L2"],
    ];
    for (const [text, expected] of cases) {
      expect(
        run(com009Detector, [item("comment", text)]).map((f) => f.match),
        text,
      ).toEqual([expected]);
    }
  });

  it("flags PRD section references in every shape", () => {
    const cases: [string, string][] = [
      ["Follows PRD 4.5.1 for the retry cap.", "PRD 4.5.1"],
      ["Follows PRD 4.5 for the retry cap.", "PRD 4.5"],
      ["Follows (PRD 4.5.1) for the retry cap.", "(PRD 4.5.1)"],
      ["Follows PRD section 4.5.1 for the retry cap.", "PRD section 4.5.1"],
      ["Follows PRD section 4.5 for the retry cap.", "PRD section 4.5"],
    ];
    for (const [text, expected] of cases) {
      expect(
        run(com009Detector, [item("comment", text)]).map((f) => f.match),
        text,
      ).toEqual([expected]);
    }
  });

  it("flags a parenthesised note that opens with an id list and continues with text as one hit", () => {
    const cases: [string, string][] = [
      ["Adoption by effect (I6; specs S4, S7, S10).", "(I6; specs S4, S7, S10)"],
      ["Whether a scan is due (I6 cheap check): only on activity.", "(I6 cheap check)"],
      [
        "Surface (S11 round 7 \u2014 the mode name only; the skill holds the rule).",
        "(S11 round 7 \u2014 the mode name only; the skill holds the rule)",
      ],
      ["Repo audit (T12, pure core): runs the pipeline.", "(T12, pure core)"],
      ["Directives (T9 matrix) are excluded.", "(T9 matrix)"],
      ["Rows derive from documents (S5 inverted): empty rows drop.", "(S5 inverted)"],
      ["Rows shown under them (S8/C5).", "(S8/C5)"],
      ["Write route (I3; specs S2, S3, S4, S10).", "(I3; specs S2, S3, S4, S10)"],
      ["Worktrees seen at start (I6 baseline).", "(I6 baseline)"],
      ["Shared list does not carry it (S11 round 7).", "(S11 round 7)"],
      ["The rule is stated once (S11/S12 dedupe).", "(S11/S12 dedupe)"],
      ["The title (S1 path now via the tool).", "(S1 path now via the tool)"],
    ];
    for (const [text, expected] of cases) {
      const findings = run(com009Detector, [item("comment", text)]);
      expect(
        findings.map((f) => f.match),
        text,
      ).toEqual([expected]);
      expect(findings[0]?.evidence, text).toContain(expected.slice(0, 30));
    }
  });

  it("fires on docstrings as well as comments, once per distinct hit", () => {
    const findings = run(com009Detector, [
      item("docstring", "Handles the empty case (S5); see PRD 4.5.1."),
    ]);
    expect(findings.map((f) => f.match)).toEqual(["(S5)", "PRD 4.5.1"]);
  });

  it("does not flag bare ids, lowercase forms, spaced ids, or a bare PRD mention", () => {
    expect(
      run(com009Detector, [
        item("comment", "The S1 slot and T1 worker drain into I6 and L3 queues."),
        item("comment", "Lowercase (s5), odd t3 and prd 4.5.1 never count."),
        item("comment", "A spaced (S 5) group is not an id."),
        item("comment", "See the PRD for the details of this section."),
        item("comment", "Retries are capped because the server resets idle connections."),
      ]),
    ).toEqual([]);
  });

  it("does not flag a spaced or word-like id, a section word, or an over-long trailing note", () => {
    const longNote = `(S5 ${"word ".repeat(30).trim()})`;
    expect(
      run(com009Detector, [
        item("comment", "A spaced (S 5) group is not an id."),
        item("comment", "See (section 5) for the layout."),
        item("comment", "The bare S1 slot drains into the queue."),
        item("comment", "Glued tokens (xS5) and (S5x) and wordS5 stay prose."),
        item("comment", `A long note ${longNote} never becomes one hit.`),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-COM-010 future-intent placeholders", () => {
  it("flags future-intent placeholders in comments", () => {
    const cases: [string, string][] = [
      ["Validation for empty queues will be added later.", "will be added later"],
      ["Retry support will be implemented in the future.", "will be implemented in the future"],
      ["This hook is a future enhancement for callers.", "future enhancement"],
      ["Add more validation once the queue shape settles.", "Add more validation"],
      ["Handle additional cases when the store is cold.", "Handle additional cases"],
      ["This cache can be extended later.", "can be extended later"],
      ["Legacy mode is not yet supported.", "not yet supported"],
      ["The fallback path is to be implemented.", "to be implemented"],
      ["Implement token bucketing in the future.", "Implement token bucketing in the future"],
      ["Add rate limiting later when traffic grows.", "Add rate limiting later"],
    ];
    for (const [text, expected] of cases) {
      const findings = run(com010Detector, [item("comment", text)]);
      expect(
        findings.map((f) => f.match),
        text,
      ).toEqual([expected]);
      expect(findings[0]?.evidence, text).toContain(expected);
    }
  });

  it("flags docstring placeholders too, once per item", () => {
    const findings = run(com010Detector, [
      item(
        "docstring",
        "Handles retries; more validation will be added later and errors are not yet handled.",
      ),
    ]);
    expect(findings).toHaveLength(1);
  });

  it("does not flag runtime prose or quoted/backticked vocabulary", () => {
    expect(
      run(com010Detector, [
        item("comment", "The retry runs later when the connection resets."),
        item("comment", "Timeouts are handled later by the scheduler at runtime."),
        item("comment", "The cache is updated whenever the file changes on disk."),
        item(
          "comment",
          'The vocabulary names "will be added later" and "future enhancement" here.',
        ),
        item("comment", "Placeholders like `not yet implemented` are vocabulary here."),
      ]),
    ).toEqual([]);
  });

  it("ignores directive items", () => {
    expect(
      run(com010Detector, [
        item("comment", "eslint-disable -- will be added later", { subtype: "directive" }),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-COM-011 check suppression without a reason", () => {
  const directive = (text: string) => item("comment", text, { subtype: "directive" });

  it("flags suppressions that carry only codes or nothing", () => {
    const cases = [
      "eslint-disable",
      "eslint-disable-next-line",
      "eslint-disable-next-line no-undef, @typescript-eslint/no-explicit-any",
      "biome-ignore lint/complexity/noExplicitAny",
      "@ts-expect-error",
      "@ts-ignore",
      "noqa: F401, E501",
      "type: ignore",
      "type: ignore[misc]",
      "pylint: disable=missing-docstring",
      "shellcheck disable=SC2086",
      "nolint",
    ];
    for (const text of cases) {
      const findings = run(com011Detector, [directive(text)]);
      expect(
        findings.map((f) => f.match),
        text,
      ).toEqual([text]);
      expect(findings[0]?.ruleId, text).toBe("CQ-COM-011");
    }
  });

  it("does not flag suppressions that state a reason", () => {
    expect(
      run(com011Detector, [
        directive("eslint-disable-next-line -- legacy parser shape still reaches this call"),
        directive("biome-ignore lint/complexity/noExplicitAny: the host passes untyped rows"),
        directive("@ts-expect-error legacy API returns null beside this call"),
        directive("noqa: F401 -- re-exported for the public module surface"),
        directive("type: ignore[misc] -- the stub predates the typed overloads"),
      ]),
    ).toEqual([]);
  });

  it("does not flag non-suppression directives or ordinary comments", () => {
    expect(
      run(com011Detector, [
        directive("#!/usr/bin/env node"),
        directive("go:build linux"),
        directive("fmt:off"),
        directive("cspell:words workspace"),
        item("comment", "eslint-disable mentioned as vocabulary in prose"),
      ]),
    ).toEqual([]);
  });

  it("other detectors ignore directive items", () => {
    const todo = directive("eslint-disable TODO: handle empty input");
    expect(run(com003Detector, [todo])).toEqual([]);
    expect(run(com002Detector, [directive("Author: Jane Doe")])).toEqual([]);
    expect(run(com009Detector, [directive("eslint-disable (S5)")])).toEqual([]);
    expect(run(com005Detector, [directive("Changed the parser to reject tokens")])).toEqual([]);
    expect(
      run(com001Detector, [item("comment", "const x = compute(y);", { subtype: "directive" })]),
    ).toEqual([]);
    expect(
      run(com004Detector, [
        item("comment", "retry count value", {
          subtype: "directive",
          context: { adjacentCode: "const retryCountValue = lookupRetryCountValue();" },
        }),
      ]),
    ).toEqual([]);
  });
});

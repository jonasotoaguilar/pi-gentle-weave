/**
 * Relational/consistency detectors (T4): per-rule boundaries, evidence content, abstention
 * without optional collaborators, profile disabling, and deterministic ordering with T3 rules.
 */
import { describe, expect, it } from "vitest";
import { detectFindings } from "../../../lib/content-quality/detect/registry.ts";
import {
  com004Detector,
  com006Detector,
  com007Detector,
  dst001Detector,
  dst002Detector,
  dst003Detector,
} from "../../../lib/content-quality/detect/relational.ts";
import type { DetectContext, Detector } from "../../../lib/content-quality/detect/types.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  type ContentQualityConfig,
  type ContentQualityProfile,
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const baseProfile = resolveProfile(defaultContentQualityConfig);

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
    change: extra.change ?? { added: text },
    origin: { toolCallId: "c1", toolName: "write" },
    confidence: "structural",
  };
}

interface RunOptions {
  hunks?: DetectContext["hunks"];
  readFile?: DetectContext["readFile"];
  fileTexts?: DetectContext["fileTexts"];
  profile?: ContentQualityProfile;
}

function detect(
  detector: Detector,
  items: ContentItem[],
  opts: RunOptions = {},
): ReturnType<Detector["detect"]> {
  const ctx: DetectContext = {
    items,
    hunks: opts.hunks ?? [],
    profile: opts.profile ?? baseProfile,
    fileExists: () => false,
    ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
    ...(opts.fileTexts !== undefined ? { fileTexts: opts.fileTexts } : {}),
  };
  return detector.detect(ctx);
}

function fullCtx(items: ContentItem[], opts: RunOptions = {}): DetectContext {
  return {
    items,
    hunks: opts.hunks ?? [],
    profile: opts.profile ?? baseProfile,
    fileExists: () => false,
    ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
  };
}

const withConfig = (patch: Partial<ContentQualityConfig>): ContentQualityProfile =>
  resolveProfile({ ...defaultContentQualityConfig, ...patch });

describe("CQ-COM-004 restating comment", () => {
  const adjacent = { adjacentCode: "const retryCountValue = lookupRetryCountValue();" };

  it("flags a comment fully covered by the adjacent code tokens", () => {
    const findings = detect(com004Detector, [
      item("comment", "retry count value", { context: adjacent }),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toBe("retry count value");
    expect(findings[0]?.evidence).toContain('shares "retry"');
    expect(findings[0]?.evidence).toContain('"count"');
    expect(findings[0]?.evidence).toContain('"value"');
  });

  it("does not fire when a rationale marker is present, even if covered", () => {
    expect(
      detect(com004Detector, [
        item("comment", "retry count value because the cache resets", { context: adjacent }),
      ]),
    ).toEqual([]);
    expect(
      detect(com004Detector, [
        item("comment", "retry count value, only if the cache is warm", { context: adjacent }),
      ]),
    ).toEqual([]);
  });

  it("does not fire below the minimum token count, below coverage, or without adjacent code", () => {
    expect(detect(com004Detector, [item("comment", "retry count", { context: adjacent })])).toEqual(
      [],
    );
    expect(
      detect(com004Detector, [
        item("comment", "retry count value explains the backoff policy", { context: adjacent }),
      ]),
    ).toEqual([]);
    expect(detect(com004Detector, [item("comment", "retry count value")])).toEqual([]);
  });

  it("splits camel/snake identifiers in the comment before comparing", () => {
    const findings = detect(com004Detector, [
      item("comment", "increments retry_count_value by one", {
        context: { adjacentCode: "retryCountValue += 1;" },
      }),
    ]);
    // Only retry/count/value are shared; increments/by/one keep coverage below threshold.
    expect(findings).toEqual([]);
    const covered = detect(com004Detector, [
      item("comment", "retry_count_value", { context: adjacent }),
    ]);
    expect(covered).toHaveLength(1);
  });
});

describe("CQ-COM-006 non-local reference", () => {
  const fileText = [
    "export function parseTokens(input: string): string[] {",
    "  // Delegates to `normalizeTokens` for the actual work.",
    '  return input.split(",");',
    "}",
    "",
  ].join("\n");
  const comment = () =>
    item("comment", "Delegates to `normalizeTokens` for the actual work.", {
      location: { file: "a.ts", startLine: 2, endLine: 2 },
      context: { enclosingSymbol: "parseTokens" },
    });

  it("flags a backticked identifier absent from the file outside the comment", () => {
    const findings = detect(com006Detector, [comment()], { readFile: () => fileText });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toBe("normalizeTokens");
    expect(findings[0]?.evidence).toContain("normalizeTokens");
  });

  it("abstains without readFile and when the identifier exists elsewhere in the file", () => {
    expect(detect(com006Detector, [comment()])).toEqual([]);
    const withUse = `${fileText}export const again = normalizeTokens;\ndeclare const normalizeTokens: unknown;\n`;
    expect(detect(com006Detector, [comment()], { readFile: () => withUse })).toEqual([]);
  });

  it("excludes the enclosing symbol's own name and common English words", () => {
    const own = item("comment", "parseTokens handles `value` here", {
      location: { file: "a.ts", startLine: 2, endLine: 2 },
      context: { enclosingSymbol: "parseTokens" },
    });
    expect(detect(com006Detector, [own], { readFile: () => fileText })).toEqual([]);
  });

  it("flags camelCase and snake_case tokens, one finding per name", () => {
    const c = item("comment", "Uses mergeQueueItems and retry_policy_now.", {
      location: { file: "a.ts", startLine: 2, endLine: 2 },
      context: { enclosingSymbol: "parseTokens" },
    });
    const findings = detect(com006Detector, [c], { readFile: () => fileText });
    expect(findings.map((f) => f.match).sort()).toEqual(["mergeQueueItems", "retry_policy_now"]);
  });
});

describe("CQ-COM-007 docstring/comment duplicate", () => {
  const doc = () =>
    item("docstring", "Returns the retry count for the active worker", {
      location: { file: "a.ts", startLine: 1, endLine: 3 },
      context: {
        enclosingSymbol: "retryCount",
        adjacentCode: "export function retryCount(): number {",
      },
    });
  const comment = (text: string, startLine = 5) =>
    item("comment", text, {
      location: { file: "a.ts", startLine, endLine: startLine },
      context: { enclosingSymbol: "retryCount" },
    });

  it("flags a comment sharing essentially the docstring tokens", () => {
    const findings = detect(com007Detector, [
      doc(),
      comment("returns the retry count for the active worker"),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.surface).toBe("comment");
    expect(findings[0]?.evidence).toContain('"retry"');
    expect(findings[0]?.evidence).toContain('"worker"');
  });

  it("does not fire when the overlap is low or the pair is far apart in another scope", () => {
    expect(
      detect(com007Detector, [doc(), comment("The worker thread polls the queue every second")]),
    ).toEqual([]);
    const far = item("comment", "returns the retry count for the active worker", {
      location: { file: "a.ts", startLine: 80, endLine: 80 },
      context: { enclosingSymbol: "otherThing" },
    });
    expect(detect(com007Detector, [doc(), far])).toEqual([]);
  });
});

describe("CQ-DST-001 stale docstring", () => {
  const oldText =
    "/**\n * Returns how many tries were made before giving up.\n */\nexport function attemptCount(): number {\n  const count = readAttempts();\n  return count;\n}\n";
  const newText =
    "/**\n * Returns how many tries were made before giving up.\n */\nexport function attemptCount(): number {\n  const totalAttempts = readAttempts();\n  return totalAttempts;\n}\n";

  it("flags an unchanged docstring beside added/removed identifiers", () => {
    const findings = detect(dst001Detector, [], {
      hunks: [{ file: "a.ts", added: newText, oldText, newText }],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe("CQ-DST-001");
    expect(findings[0]?.evidence).toContain("totalAttempts");
    expect(findings[0]?.evidence).toContain("count");
    expect(findings[0]?.match).toContain("Returns how many tries");
    expect(findings[0]?.startLine).toBe(1);
  });

  it("flags symbol-aware staleness when the hunk fragment excludes the docstring but fileTexts locate it unchanged", () => {
    const postText = newText;
    const findings = detect(dst001Detector, [], {
      hunks: [
        {
          file: "a.ts",
          added: "  const totalAttempts = readAttempts();",
          oldText: "  const count = readAttempts();",
          newText: "  const totalAttempts = readAttempts();",
        },
      ],
      fileTexts: { "a.ts": postText },
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("totalAttempts");
    expect(findings[0]?.evidence).toContain("count");
    expect(findings[0]?.startLine).toBe(1);
  });

  it("abstains symbol-aware detection without post-edit text", () => {
    expect(
      detect(dst001Detector, [], {
        hunks: [
          {
            file: "a.ts",
            added: "  const totalAttempts = readAttempts();",
            oldText: "  const count = readAttempts();",
            newText: "  const totalAttempts = readAttempts();",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("does not fire when the docstring mentions the changed name", () => {
    const mention = oldText.replace(
      "Returns how many tries were made before giving up.",
      "Returns totalAttempts accumulated so far.",
    );
    const mentionNew = mention
      .replace("const count", "const totalAttempts")
      .replace("return count;", "return totalAttempts;");
    expect(
      detect(dst001Detector, [], {
        hunks: [{ file: "a.ts", added: mentionNew, oldText: mention, newText: mentionNew }],
      }),
    ).toEqual([]);
  });

  it("does not fire for comment-only, whitespace-only, or hunk-less changes", () => {
    const commentOnly = newText
      .replaceAll("totalAttempts", "count")
      .replace("const count =", "const count /* tries */ =");
    expect(
      detect(dst001Detector, [], {
        hunks: [{ file: "a.ts", added: commentOnly, oldText, newText: commentOnly }],
      }),
    ).toEqual([]);
    const whitespace = oldText.replace("  const count", "    const count");
    expect(
      detect(dst001Detector, [], {
        hunks: [{ file: "a.ts", added: whitespace, oldText, newText: whitespace }],
      }),
    ).toEqual([]);
    expect(detect(dst001Detector, [], { hunks: [{ file: "a.ts", added: newText }] })).toEqual([]);
    expect(detect(dst001Detector, [])).toEqual([]);
  });
});

describe("CQ-DST-002 missing sibling section", () => {
  const sibling = (name: string, startLine: number) =>
    item(
      "docstring",
      [
        `Does the ${name} work carefully and safely.`,
        "The result must stay within the supported range.",
        `@param input - the ${name} input`,
        "@returns the computed result",
      ].join("\n"),
      {
        location: { file: "a.ts", startLine, endLine: startLine + 5 },
        context: {
          enclosingSymbol: name,
          adjacentCode: `export function ${name}(input: number): number {`,
        },
      },
    );
  const current = (text: string) =>
    item("docstring", text, {
      location: { file: "a.ts", startLine: 20, endLine: 24 },
      context: {
        enclosingSymbol: "scalePrice",
        adjacentCode: "export function scalePrice(price: number, rate: number): number {",
      },
    });

  it("flags a docstring omitting the returns section siblings use", () => {
    const findings = detect(dst002Detector, [
      sibling("first", 1),
      sibling("second", 8),
      current(
        "Scales a price by the current tax rate.\nThe rate is a fraction between zero and one.\n@param price - the net price before tax\n@param rate - the fractional tax rate",
      ),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("returns");
    expect(findings[0]?.match).toContain("Scales a price");
  });

  it("flags a missing params section and abstains with fewer than two siblings", () => {
    const missingParams = current(
      "Scales a price by the current tax rate.\nThe rate is a fraction between zero and one.\n@returns the scaled price",
    );
    const findings = detect(dst002Detector, [
      sibling("first", 1),
      sibling("second", 8),
      missingParams,
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("params");

    const oneSibling = detect(dst002Detector, [sibling("first", 1), missingParams]);
    expect(oneSibling).toEqual([]);
  });

  it("does not fire when the section is present", () => {
    const complete = current(
      "Scales a price by the current tax rate.\n@param price - the net price\n@param rate - the rate\n@returns the scaled price",
    );
    expect(detect(dst002Detector, [sibling("first", 1), sibling("second", 8), complete])).toEqual(
      [],
    );
  });
});

describe("CQ-DST-003 signature restatement", () => {
  const doc = (text: string, adjacentCode: string, name = "getUserById") =>
    item("docstring", text, { context: { enclosingSymbol: name, adjacentCode } });

  it("flags a mechanical restatement", () => {
    const findings = detect(dst003Detector, [
      doc("Gets the user by id.", "export function getUserById(id: string): string {"),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("getUserById");
  });

  it("does not fire on a genuine contract or without signature context", () => {
    expect(
      detect(dst003Detector, [
        doc(
          "Deletes a workspace and removes every file it contains. Fails when a queued job still references it.",
          "export function deleteWorkspace(workspaceId: string): void {",
          "deleteWorkspace",
        ),
        doc("Gets the user by id.", ""),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-DST-003 / others surface discipline", () => {
  it("only considers its own surface", () => {
    expect(
      detect(dst003Detector, [
        item("comment", "Gets the user by id.", {
          context: {
            enclosingSymbol: "getUserById",
            adjacentCode: "export function getUserById(id: string): string {",
          },
        }),
      ]),
    ).toEqual([]);
  });
});

describe("registry integration with relational rules", () => {
  it("orders relational findings in catalog order alongside T3 rules", () => {
    const items = [
      item("comment", "TODO: handle empty input", {
        location: { file: "a.ts", startLine: 9, endLine: 9 },
      }),
      item("comment", "retry count value", {
        location: { file: "a.ts", startLine: 2, endLine: 2 },
        context: { adjacentCode: "const retryCountValue = lookupRetryCountValue();" },
      }),
    ];
    const findings = detectFindings(fullCtx(items));
    expect(findings.map((f) => f.ruleId)).toEqual(["CQ-COM-003", "CQ-COM-004"]);
  });

  it("honors rule disable through the profile", () => {
    const items = [
      item("comment", "retry count value", {
        context: { adjacentCode: "const retryCountValue = lookupRetryCountValue();" },
      }),
    ];
    expect(detectFindings(fullCtx(items)).map((f) => f.ruleId)).toEqual(["CQ-COM-004"]);
    const disabled = withConfig({ rules: { "CQ-COM-004": "off" } });
    expect(detectFindings(fullCtx(items, { profile: disabled }))).toEqual([]);
  });

  it("keeps match and evidence non-empty for every relational finding", () => {
    const items = [
      item("comment", "TODO: handle empty input"),
      item("comment", "retry count value", {
        context: { adjacentCode: "const retryCountValue = lookupRetryCountValue();" },
      }),
    ];
    const profile = baseProfile;
    for (const finding of detectFindings(fullCtx(items, { profile }))) {
      expect(finding.match.trim()).not.toBe("");
      expect(finding.evidence.trim()).not.toBe("");
    }
  });
});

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
  com008Detector,
  dst001Detector,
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

const baseProfile = resolveProfile({ ...defaultContentQualityConfig, enabled: true });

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
  fileExists?: DetectContext["fileExists"];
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
    fileExists: opts.fileExists ?? (() => false),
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
    fileExists: opts.fileExists ?? (() => false),
    ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
    ...(opts.fileTexts !== undefined ? { fileTexts: opts.fileTexts } : {}),
  };
}

const withConfig = (patch: Partial<ContentQualityConfig>): ContentQualityProfile =>
  resolveProfile({ ...defaultContentQualityConfig, enabled: true, ...patch });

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

  it("flags a fragile path reference that fileExists cannot find (no readFile needed)", () => {
    const c = item("comment", "See src/old.ts for the previous layout.", {
      location: { file: "a.ts", startLine: 2, endLine: 2 },
    });
    const findings = detect(com006Detector, [c]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toBe("src/old.ts");
    expect(findings[0]?.evidence).toBe('path "src/old.ts" not found');
  });

  it("resolves paths relative to the comment file directory and stays silent when it exists", () => {
    const c = item("comment", "Mirrors ./old.ts beside this file.", {
      location: { file: "src/a.ts", startLine: 2, endLine: 2 },
    });
    const seen: string[] = [];
    const findings = detect(com006Detector, [c], {
      fileExists: (path) => {
        seen.push(path);
        return path === "src/old.ts";
      },
    });
    expect(findings).toEqual([]);
    expect(seen).toContain("src/old.ts");
  });

  it("skips absolute, URL and template path patterns and plain slash prose", () => {
    const c = item(
      "comment",
      "See https://example.com/src/old.ts, /etc/old.ts, src/<name>.ts and and/or notes.",
      { location: { file: "a.ts", startLine: 2, endLine: 2 } },
    );
    expect(detect(com006Detector, [c])).toEqual([]);
  });

  it("abstains on paths when fileExists throws", () => {
    const c = item("comment", "See src/old.ts for the previous layout.", {
      location: { file: "a.ts", startLine: 2, endLine: 2 },
    });
    expect(
      detect(com006Detector, [c], {
        fileExists: () => {
          throw new Error("cannot resolve");
        },
      }),
    ).toEqual([]);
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

describe("CQ-COM-008 stale inline comment beside changed code", () => {
  const attachedPost = [
    "// Retries are capped at three because the server resets idle connections.",
    "export function fetchWithRetry(): number {",
    "  return send(4);",
    "}",
    "",
    "declare function send(n: number): number;",
    "",
  ].join("\n");
  const fragmentHunk = {
    file: "a.ts",
    added: "  return send(4);",
    oldText: "  return send(3);",
    newText: "  return send(4);",
  };

  it("flags an attached comment unchanged beside code changed inside its symbol", () => {
    const findings = detect(com008Detector, [], {
      hunks: [fragmentHunk],
      fileTexts: { "a.ts": attachedPost },
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "CQ-COM-008", surface: "comment", startLine: 1 });
    expect(findings[0]?.evidence).toContain("fetchWithRetry");
    expect(findings[0]?.evidence).toContain("L1");
    expect(findings[0]?.match).toContain("Retries are capped at three");
  });

  it("flags a body comment of the changed symbol and a multi-line block once", () => {
    const bodyPost = [
      "export function work(): number {",
      "  const total = readTotal();",
      "  // Total is reported in milliseconds for callers.",
      "  return total;",
      "}",
      "",
      "declare function readTotal(): number;",
      "",
    ].join("\n");
    const bodyFindings = detect(com008Detector, [], {
      hunks: [
        {
          file: "a.ts",
          added: "  const total = readTotal();",
          oldText: "  const totalOld = readTotal();",
          newText: "  const total = readTotal();",
        },
      ],
      fileTexts: { "a.ts": bodyPost },
    });
    expect(bodyFindings).toHaveLength(1);
    expect(bodyFindings[0]?.startLine).toBe(3);

    const blockOld = [
      "/* Retries are capped at three",
      "   because the server resets idle connections. */",
      "export function fetchWithRetry(): number {",
      "  return send(3);",
      "}",
      "",
    ].join("\n");
    const blockNew = blockOld.replace("send(3)", "send(4)");
    const blockFindings = detect(com008Detector, [], {
      hunks: [{ file: "a.ts", added: blockNew, oldText: blockOld, newText: blockNew }],
      fileTexts: { "a.ts": blockNew },
    });
    expect(blockFindings).toHaveLength(1);
    expect(blockFindings[0]?.startLine).toBe(1);
  });

  it("stays silent when the comment was updated in the same hunk", () => {
    const oldText = attachedPost
      .replace("capped at three", "capped at three")
      .replace("send(4)", "send(3)");
    const newText = attachedPost.replace("capped at three", "capped at four");
    expect(
      detect(com008Detector, [], {
        hunks: [{ file: "a.ts", added: newText, oldText, newText }],
        fileTexts: { "a.ts": newText },
      }),
    ).toEqual([]);
  });

  it("stays silent for comment-only changes and abstains without post-edit text", () => {
    const changedComment = attachedPost.replace("capped at three", "capped at four times");
    expect(
      detect(com008Detector, [], {
        hunks: [
          { file: "a.ts", added: changedComment, oldText: attachedPost, newText: changedComment },
        ],
        fileTexts: { "a.ts": changedComment },
      }),
    ).toEqual([]);
    expect(detect(com008Detector, [], { hunks: [fragmentHunk] })).toEqual([]);
    expect(
      detect(com008Detector, [], { hunks: [fragmentHunk], fileTexts: { "a.ts": "" } }),
    ).toEqual([]);
  });

  it("does not double-report a location already flagged by CQ-DST-001", () => {
    const goOld = [
      "// Returns how many tries were made before giving up.",
      "func AttemptCount() int {",
      "\tcount := readAttempts()",
      "\treturn count",
      "}",
      "",
    ].join("\n");
    const goNew = goOld.replaceAll("count", "totalAttempts");
    const ctx = {
      hunks: [
        {
          file: "main.go",
          added: "\ttotalAttempts := readAttempts()\n\treturn totalAttempts",
          oldText: "\tcount := readAttempts()\n\treturn count",
          newText: "\ttotalAttempts := readAttempts()\n\treturn totalAttempts",
        },
      ],
      fileTexts: { "main.go": goNew },
    };
    expect(detect(dst001Detector, [], ctx)).toHaveLength(1);
    expect(detect(com008Detector, [], ctx)).toEqual([]);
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

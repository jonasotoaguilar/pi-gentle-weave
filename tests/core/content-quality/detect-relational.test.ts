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
  doc002Detector,
  doc004Detector,
  dst001Detector,
  dst002Detector,
  dst003Detector,
  ui005Detector,
  ui006Detector,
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
  otherDocs?: DetectContext["otherDocs"];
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
    ...(opts.otherDocs !== undefined ? { otherDocs: opts.otherDocs } : {}),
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
    ...(opts.otherDocs !== undefined ? { otherDocs: opts.otherDocs } : {}),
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

describe("CQ-UI-005 terminology consistency", () => {
  const profile = withConfig({
    rules: { "CQ-UI-005": "review" },
    terminology: { "Sign in": ["Log in", "Sign-in"] },
  });
  const labels = () => [
    item("ui.copy", "Sign in to continue", {
      location: { file: "a.ts", startLine: 1, endLine: 1 },
    }),
    item("ui.copy", "Log in to continue", { location: { file: "a.ts", startLine: 2, endLine: 2 } }),
  ];

  it("flags the variant when the declared term also appears", () => {
    const findings = detect(ui005Detector, labels(), { profile });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toBe("Log in");
    expect(findings[0]?.evidence).toContain("Sign in");
  });

  it("requires both term and variant, and a declared terminology", () => {
    expect(detect(ui005Detector, labels().slice(1), { profile })).toEqual([]);
    expect(detect(ui005Detector, labels())).toEqual([]);
    expect(detect(ui005Detector, labels(), { profile: withConfig({ terminology: {} }) })).toEqual(
      [],
    );
  });

  it("is off by default through the registry", () => {
    expect(detectFindings(fullCtx(labels()))).toEqual([]);
    const enabled = detectFindings(fullCtx(labels(), { profile }));
    expect(enabled.map((f) => f.ruleId)).toEqual(["CQ-UI-005"]);
  });
});

describe("CQ-UI-006 casing consistency", () => {
  const profile = withConfig({ rules: { "CQ-UI-006": "review" } });
  const label = (text: string, line: number) =>
    item("ui.copy", text, { location: { file: "a.ts", startLine: line, endLine: line } });

  it("flags the minority casing against the sibling majority", () => {
    const findings = detect(
      ui006Detector,
      [
        label("Save Changes", 1),
        label("Delete Workspace", 2),
        label("Create Project", 3),
        label("Save your work", 4),
      ],
      { profile },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toBe("Save your work");
    expect(findings[0]?.evidence).toContain("title case");
  });

  it("abstains with fewer than three labels, single-word labels, ties, or a uniform style", () => {
    expect(
      detect(ui006Detector, [label("Save Changes", 1), label("Save your work", 2)], { profile }),
    ).toEqual([]);
    expect(
      detect(
        ui006Detector,
        [label("Save", 1), label("Delete", 2), label("Cancel", 3), label("Settings", 4)],
        { profile },
      ),
    ).toEqual([]);
    expect(
      detect(
        ui006Detector,
        [
          label("Save Changes", 1),
          label("Delete Workspace", 2),
          label("Save your work", 3),
          label("Delete your draft", 4),
        ],
        { profile },
      ),
    ).toEqual([]);
    expect(
      detect(
        ui006Detector,
        [label("Save Changes", 1), label("Delete Workspace", 2), label("Create Project", 3)],
        { profile },
      ),
    ).toEqual([]);
  });
});

describe("CQ-DOC-002 near-duplicate paragraph", () => {
  const paragraph =
    "Retry policy: clients must back off exponentially after each failed attempt and must stop after five tries so the server can recover cleanly during an outage window.";
  const docItem = () =>
    item("docs", paragraph, {
      location: { file: "docs/guide.md", startLine: 3, endLine: 5 },
      subtype: "unknown",
    });

  it("flags a paragraph duplicated in another doc, naming that file", () => {
    const findings = detect(doc002Detector, [docItem()], {
      otherDocs: [{ file: "docs/notes.md", text: `# Notes\n\n${paragraph}\n` }],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("docs/notes.md");
    expect(findings[0]?.evidence).toContain("similar");
  });

  it("abstains without otherDocs, for unrelated docs, and for short paragraphs", () => {
    expect(detect(doc002Detector, [docItem()])).toEqual([]);
    expect(
      detect(doc002Detector, [docItem()], {
        otherDocs: [
          {
            file: "docs/billing.md",
            text: "# Billing\n\nInvoices are issued monthly and list every charge with tax.\n",
          },
        ],
      }),
    ).toEqual([]);
    const short = item("docs", "Short paragraph here.", {
      location: { file: "docs/short.md", startLine: 1, endLine: 1 },
    });
    expect(
      detect(doc002Detector, [short], {
        otherDocs: [{ file: "docs/notes.md", text: "# Notes\n\nShort paragraph here.\n" }],
      }),
    ).toEqual([]);
  });
});

describe("CQ-DOC-004 accepted ADR edited in place", () => {
  const oldText =
    "# ADR: Use Redis\n\nStatus: Accepted\n\n## Decision\n\nUse in-memory maps for the session cache.\n";
  const newText =
    "# ADR: Use Redis\n\nStatus: Accepted\n\n## Decision\n\nUse Redis for the session cache.\n";
  const hunk = (o: string, n: string) => [
    { file: "docs/adr/0002-use-redis.md", added: n, oldText: o, newText: n },
  ];

  it("flags a body edit to an accepted ADR", () => {
    const findings = detect(doc004Detector, [], {
      hunks: hunk(oldText, newText),
      readFile: () => newText,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toContain("Use Redis for the session cache");
    expect(findings[0]?.evidence).toContain("Accepted");
    expect(findings[0]?.startLine).toBeGreaterThanOrEqual(1);
  });

  it("abstains without readFile, for proposed ADRs, status-only edits, and superseding additions", () => {
    expect(detect(doc004Detector, [], { hunks: hunk(oldText, newText) })).toEqual([]);
    expect(
      detect(doc004Detector, [], {
        hunks: hunk(oldText, newText),
        readFile: () => newText.replace("Accepted", "Proposed"),
      }),
    ).toEqual([]);
    const statusOnlyOld = oldText.replace("Accepted", "Proposed");
    expect(
      detect(doc004Detector, [], { hunks: hunk(statusOnlyOld, oldText), readFile: () => oldText }),
    ).toEqual([]);
    const superseding = `${oldText}\nThis decision is superseded by ADR 0003.\n`;
    expect(
      detect(doc004Detector, [], {
        hunks: hunk(oldText, superseding),
        readFile: () => superseding,
      }),
    ).toEqual([]);
    // Formatting-only: trailing whitespace on every line.
    const formatted = oldText.replace(/\n/g, "  \n");
    expect(
      detect(doc004Detector, [], {
        hunks: hunk(`${oldText}  \n`, formatted),
        readFile: () => formatted,
      }),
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
    const items = [item("ui.copy", "Sign in to continue"), item("ui.copy", "Log in to continue")];
    const enabled = withConfig({
      rules: { "CQ-UI-005": "review" },
      terminology: { "Sign in": ["Log in"] },
    });
    expect(detectFindings(fullCtx(items, { profile: enabled })).map((f) => f.ruleId)).toEqual([
      "CQ-UI-005",
    ]);
    const disabled = withConfig({
      rules: { "CQ-UI-005": "off" },
      terminology: { "Sign in": ["Log in"] },
    });
    expect(detectFindings(fullCtx(items, { profile: disabled }))).toEqual([]);
  });

  it("keeps match and evidence non-empty for every relational finding", () => {
    const items = [
      item("ui.copy", "Sign in to continue"),
      item("ui.copy", "Log in to continue"),
      item("comment", "retry count value", {
        context: { adjacentCode: "const retryCountValue = lookupRetryCountValue();" },
      }),
    ];
    const profile = withConfig({
      rules: { "CQ-UI-005": "review" },
      terminology: { "Sign in": ["Log in"] },
    });
    for (const finding of detectFindings(fullCtx(items, { profile }))) {
      expect(finding.match.trim()).not.toBe("");
      expect(finding.evidence.trim()).not.toBe("");
    }
  });
});

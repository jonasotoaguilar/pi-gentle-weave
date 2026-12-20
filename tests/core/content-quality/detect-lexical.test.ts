import { describe, expect, it } from "vitest";
import {
  cli001Detector,
  cli002Detector,
  com002Detector,
  com003Detector,
  com005Detector,
  tool002Detector,
  tool003Detector,
  ui001Detector,
  ui002Detector,
  ui003Detector,
  ui004Detector,
} from "../../../lib/content-quality/detect/lexical.ts";
import type { DetectContext, Detector } from "../../../lib/content-quality/detect/types.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const profile = resolveProfile(defaultContentQualityConfig);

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

  it("does not flag license headers or a short dash run inside prose", () => {
    expect(
      run(com002Detector, [
        item("comment", "Copyright 2024 Acme Corp. Licensed under the MIT License."),
        item("comment", "Use -- as a separator in the middle of a sentence"),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-COM-003 TODO without owner", () => {
  it("flags a bare marker", () => {
    const findings = run(com003Detector, [item("comment", "TODO: handle empty input")]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "CQ-COM-003", match: "TODO" });
    expect(findings[0]?.evidence).toContain("without owner or issue reference");
  });

  it("accepts an owner, an issue number, a ticket key, and a URL", () => {
    expect(
      run(com003Detector, [
        item("comment", "TODO(@jon): migrate the parser"),
        item("comment", "FIXME: see #42 for the details"),
        item("comment", "XXX: tracked as ABC-123 in the backlog"),
        item("comment", "TODO: https://example.com/issues/12"),
      ]),
    ).toEqual([]);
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

describe("CQ-UI-001 / CQ-CLI-001 internal leak", () => {
  it("flags each leak shape with the token as match", () => {
    const cases: [string, string][] = [
      ["Field user_id is required", "user_id"],
      ["Value fetchUser failed", "fetchUser"],
      ["The value is null here", "null"],
      ["A TypeError was raised", "TypeError"],
      ["See src/components/Button.tsx for details", "src/components/Button.tsx"],
      ["Request returned HTTP 500", "HTTP 500"],
    ];
    for (const [text, token] of cases) {
      const findings = run(ui001Detector, [item("ui.copy", text)]);
      expect(
        findings.map((f) => f.match),
        text,
      ).toEqual([token]);
      expect(findings[0]?.evidence).not.toBe("");
    }
  });

  it("flags a stack token and a status-code phrase", () => {
    const stack = run(ui001Detector, [
      item("ui.copy", "at save (src/save.ts:10:3) the write failed"),
    ]);
    expect(stack.map((f) => f.match)).toEqual(["at save (src/save.ts:10:3)"]);
    const status = run(ui001Detector, [item("ui.copy", "The request failed with status 503")]);
    expect(status[0]?.match).toContain("status 503");
  });

  it("does not flag interpolation variables or plain prose on the wrong surface", () => {
    expect(run(ui001Detector, [item("ui.copy", "Hello ${userName}, welcome back")])).toEqual([]);
    expect(run(ui001Detector, [item("ui.copy", "Save changes to the workspace")])).toEqual([]);
    expect(run(cli001Detector, [item("ui.copy", "Field user_id is required")])).toEqual([]);
    expect(run(ui001Detector, [item("cli.text", "Field user_id is required")])).toEqual([]);
    const cli = run(cli001Detector, [item("cli.text", "Field user_id is required")]);
    expect(cli.map((f) => f.ruleId)).toEqual(["CQ-CLI-001"]);
  });
});

describe("CQ-UI-002 raw error interpolation", () => {
  it("flags err.message interpolation, String(error), and err.code", () => {
    expect(
      run(ui002Detector, [item("ui.copy", "Failed: ${err.message}")]).map((f) => f.match),
    ).toEqual(["${err.message}"]);
    expect(
      run(ui002Detector, [item("ui.copy", "Failed: " + "String(error)")]).map((f) => f.match),
    ).toEqual(["String(error)"]);
    expect(
      run(ui002Detector, [item("ui.copy", "Code err.code shown")]).map((f) => f.match),
    ).toEqual(["err.code"]);
  });

  it("does not flag a plain interpolated name", () => {
    expect(run(ui002Detector, [item("ui.copy", "Hello ${name}, welcome")])).toEqual([]);
  });
});

describe("CQ-UI-003 unfilled placeholder", () => {
  it("flags numbered, named, and percent placeholders", () => {
    expect(run(ui003Detector, [item("ui.copy", "You have {0} messages")])[0]?.match).toBe("{0}");
    expect(run(ui003Detector, [item("ui.copy", "Welcome {name} back")])[0]?.match).toBe("{name}");
    expect(run(ui003Detector, [item("ui.copy", "Insert %s here")])[0]?.match).toBe("%s");
  });

  it("abstains when a formatting call will fill the placeholder, and ignores ${} interpolation", () => {
    const formatItem = item("ui.copy", "Hello {name}, welcome", {
      context: { adjacentCode: 'const msg = format("Hello {name}, welcome", name);' },
    });
    expect(run(ui003Detector, [formatItem])).toEqual([]);
    expect(run(ui003Detector, [item("ui.copy", "Hello ${name}, welcome")])).toEqual([]);
  });
});

describe("CQ-UI-004 generic failure phrase", () => {
  it("flags a bare generic phrase", () => {
    const findings = run(ui004Detector, [item("ui.copy", "Something went wrong")]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.match).toBe("Something went wrong");
    expect(findings[0]?.evidence).toContain("no cause or next step");
  });

  it("accepts the same phrase with a cause or a next step", () => {
    expect(
      run(ui004Detector, [
        item("ui.copy", "Something went wrong because the request timed out"),
        item("ui.copy", "An error occurred. Please check the connection and try again"),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-CLI-002 error without cause or next command", () => {
  const errorItem = (text: string) =>
    item("cli.text", text, { subtype: "error", context: { anchorKind: "error" } });

  it("flags an error with neither cue", () => {
    const findings = run(cli002Detector, [errorItem("Invalid configuration value")]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("neither a cause nor a next command");
  });

  it("accepts a cause, a next command, and non-error items", () => {
    expect(
      run(cli002Detector, [
        errorItem("Config file not found because HOME is unset"),
        errorItem("Invalid value. Run with --config to choose another file"),
        item("cli.text", "Invalid configuration value", {
          subtype: "help",
          context: { anchorKind: "help" },
        }),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-TOOL-002 description restating the identifier", () => {
  it("flags a description that only repeats the enclosing name", () => {
    const findings = run(tool002Detector, [
      item("agent.tool", "get user", { context: { enclosingSymbol: "getUser" } }),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.evidence).toContain("getUser");
  });

  it("accepts an informative description and abstains without a name", () => {
    expect(
      run(tool002Detector, [
        item("agent.tool", "Returns the profile for a user in the current workspace", {
          context: { enclosingSymbol: "getUser" },
        }),
        item("agent.tool", "get user"),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-TOOL-003 raw ids and status enums", () => {
  it("flags *_id, uuid, and status enum shapes", () => {
    expect(
      run(tool003Detector, [item("agent.tool", "Returns user_id for the record")])[0]?.match,
    ).toBe("user_id");
    expect(
      run(tool003Detector, [item("agent.tool", "Returns the uuid of the record")])[0]?.match,
    ).toBe("uuid");
    const status = run(tool003Detector, [item("agent.tool", 'Result has status: "ACTIVE" now')]);
    expect(status[0]?.match).toContain("status");
  });

  it("accepts semantic result wording", () => {
    expect(
      run(tool003Detector, [item("agent.tool", "Returns the profile display name for the record")]),
    ).toEqual([]);
  });
});

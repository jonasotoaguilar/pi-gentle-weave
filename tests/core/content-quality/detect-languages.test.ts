/**
 * Per-language boundaries for the T5 false-positive fixes: the same prose/comment shapes
 * must not fire — and real commented-out code must fire — across the comment syntaxes
 * and statement styles of the families in `extract/languages.ts`. Items are built through
 * the real lexer (`scan`) so each case runs in that language's own comment syntax
 * (slash-slash, triple-slash doc, slash-star block, hash, double-dash, and Haskell
 * brace-dash block comments, docstrings); doc forms map
 * to the `docstring` surface exactly as the classifier does, plain forms to `comment`.
 *
 * Documented abstentions pinned here: brace-block shape only in `braces`-strategy
 * families; data formats (YAML/TOML) abstain from CQ-COM-001 entirely; bare shell
 * commands are a statement shape only for the shell profile; bare SQL statements are
 * not a shape (assignment / parenthesised-call shapes only).
 */
import { describe, expect, it } from "vitest";
import {
  com002Detector,
  com003Detector,
  com005Detector,
  com009Detector,
} from "../../../lib/content-quality/detect/lexical.ts";
import { com004Detector, com006Detector } from "../../../lib/content-quality/detect/relational.ts";
import { com001Detector } from "../../../lib/content-quality/detect/structural.ts";
import type { DetectContext, Detector } from "../../../lib/content-quality/detect/types.ts";
import { profileForPath } from "../../../lib/content-quality/extract/languages.ts";
import { scan } from "../../../lib/content-quality/extract/lexer.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const profile = resolveProfile({ ...defaultContentQualityConfig, enabled: true });

function itemsFromSource(
  file: string,
  source: string,
  context: ContentItem["context"] = {},
): ContentItem[] {
  const language = profileForPath(file);
  if (language === null) throw new Error(`no language profile for ${file}`);
  const scanned = scan(language, source);
  const items: ContentItem[] = [];
  const push = (
    surface: ContentItem["surface"],
    text: string,
    startLine: number,
    endLine: number,
  ) => {
    items.push({
      surface,
      subtype: "test",
      text,
      normalized: text.toLowerCase(),
      location: { file, startLine, endLine },
      context,
      change: { added: text },
      origin: { toolCallId: "c1", toolName: "write" },
      confidence: "structural",
    });
  };
  // Mirror the classifier: consecutive line/doc-line comments form one item.
  let lastGroup: { form: string; endLine: number; item: ContentItem } | null = null;
  for (const comment of scanned.comments) {
    const surface: ContentItem["surface"] =
      comment.form === "doc-line" || comment.form === "doc-block" ? "docstring" : "comment";
    if (
      (comment.form === "line" || comment.form === "doc-line") &&
      lastGroup !== null &&
      lastGroup.form === comment.form &&
      lastGroup.endLine + 1 === comment.startLine
    ) {
      lastGroup.item.text += `\n${comment.text}`;
      lastGroup.item.normalized = lastGroup.item.text.toLowerCase();
      lastGroup.item.location.endLine = comment.endLine;
      lastGroup.endLine = comment.endLine;
      continue;
    }
    const before = items.length;
    push(surface, comment.text, comment.startLine, comment.endLine);
    const pushed = items[before];
    lastGroup =
      pushed !== undefined && (comment.form === "line" || comment.form === "doc-line")
        ? { form: comment.form, endLine: comment.endLine, item: pushed }
        : null;
  }
  for (const stringItem of scanned.strings) {
    if (stringItem.isDocstring === true) {
      push("docstring", stringItem.text, stringItem.startLine, stringItem.endLine);
    }
  }
  return items;
}

interface RunOptions {
  fileExists?: DetectContext["fileExists"];
  fileTexts?: DetectContext["fileTexts"];
  readFile?: DetectContext["readFile"];
}

function run(
  detector: Detector,
  file: string,
  source: string,
  opts: RunOptions & { context?: ContentItem["context"] } = {},
) {
  return detector.detect({
    items: itemsFromSource(file, source, opts.context ?? {}),
    hunks: [],
    profile,
    fileExists: opts.fileExists ?? (() => false),
    ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
    ...(opts.fileTexts !== undefined ? { fileTexts: opts.fileTexts } : {}),
  });
}

const LINK_PROSE = "See {@link fetchUser} for details.";
const SHAPE_PROSE = "The options object { enabled: true, retries: 3 } controls startup.";

describe("CQ-COM-001 across languages: prose shapes do not fire", () => {
  const cases: [string, string][] = [
    ["a.ts", `// ${LINK_PROSE}\n`],
    ["a.js", `/* ${LINK_PROSE} */\n`],
    ["a.py", `# ${LINK_PROSE}\n`],
    ["a.rb", `# ${LINK_PROSE}\n`],
    ["a.rs", `/// ${LINK_PROSE}\n`],
    ["a.go", `// ${LINK_PROSE}\n`],
    ["a.java", `/** ${LINK_PROSE} */\n`],
    ["a.cs", `/// <summary>Uses <see cref="FetchUser"/> for retries.</summary>\n`],
    ["a.c", `// ${LINK_PROSE}\n`],
    ["a.cpp", `// ${LINK_PROSE}\n`],
    ["a.php", `<?php\n// ${LINK_PROSE}\n`],
    ["a.lua", `-- ${LINK_PROSE}\n`],
    ["a.hs", `-- ${LINK_PROSE}\n`],
    ["a.sql", `-- ${LINK_PROSE}\n`],
    ["a.yaml", `# ${LINK_PROSE}\n`],
  ];
  for (const [file, source] of cases) {
    it(`${file}: JSDoc/XML doc prose does not fire`, () => {
      expect(run(com001Detector, file, source)).toEqual([]);
    });
  }

  const shapeCases: [string, string][] = [
    ["a.ts", `// ${SHAPE_PROSE}\n`],
    ["a.py", `# ${SHAPE_PROSE}\n`],
    ["a.rb", `# ${SHAPE_PROSE}\n`],
    ["a.rs", `// ${SHAPE_PROSE}\n`],
    ["a.go", `// ${SHAPE_PROSE}\n`],
    ["a.java", `// ${SHAPE_PROSE}\n`],
    ["a.cs", `// ${SHAPE_PROSE}\n`],
    ["a.c", `// ${SHAPE_PROSE}\n`],
    ["a.lua", `-- ${SHAPE_PROSE}\n`],
    ["a.hs", `-- ${SHAPE_PROSE}\n`],
    ["a.sql", `-- ${SHAPE_PROSE}\n`],
    ["a.yaml", `# ${SHAPE_PROSE}\n`],
    ["a.sh", `# Retries are capped because the server resets idle connections.\n`],
  ];
  for (const [file, source] of shapeCases) {
    it(`${file}: shape prose does not fire`, () => {
      expect(run(com001Detector, file, source)).toEqual([]);
    });
  }

  it("a.py: backticked code in prose and a docstring do not fire", () => {
    expect(run(com001Detector, "a.py", "# Use `x = foo()` when the cache is cold.\n")).toEqual([]);
    expect(run(com001Detector, "a.py", '"""Uses {@link fetchUser} for details."""\n')).toEqual([]);
  });

  it("shell prose and usage signatures do not fire in # or // or -- comments; real shell commands do", () => {
    const prose =
      "Everything (scratch repos, agent dir, plans, logs) lives under one fresh temp dir.";
    expect(run(com001Detector, "a.sh", `# ${prose}\n`)).toEqual([]);
    expect(run(com001Detector, "a.py", `# ${prose}\n`)).toEqual([]);
    expect(run(com001Detector, "a.rb", `# ${prose}\n`)).toEqual([]);
    expect(run(com001Detector, "a.yaml", `# ${prose}\n`)).toEqual([]);
    expect(run(com001Detector, "a.ts", `// ${prose}\n`)).toEqual([]);
    expect(run(com001Detector, "a.lua", `-- ${prose}\n`)).toEqual([]);
    expect(
      run(
        com001Detector,
        "a.sh",
        "# check <name> <condition...>\n# run_print <cwd> <mode> [targetdir]\n",
      ),
    ).toEqual([]);
    expect(run(com001Detector, "a.sh", '# git commit -m "x"\n')).toHaveLength(1);
    expect(run(com001Detector, "a.sh", "# echo hi\n")).toHaveLength(1);
  });

  it("a.yaml/a.toml: data formats abstain from CQ-COM-001 entirely (documented abstention)", () => {
    expect(run(com001Detector, "a.yaml", "# x = foo()\n")).toEqual([]);
    expect(run(com001Detector, "a.toml", `# ${SHAPE_PROSE}\n`)).toEqual([]);
  });

  it("a.sql: a bare SQL statement is not a shape (documented abstention)", () => {
    expect(run(com001Detector, "a.sql", "-- SELECT id FROM users\n")).toEqual([]);
  });
});

describe("CQ-COM-001 across languages: real commented-out code still fires", () => {
  const cases: [string, string][] = [
    ["a.ts", "export function f(): void {\n  // const x = compute(y);\n}\n"],
    ["a.js", "function f() {\n  // fetchUser(id);\n}\n"],
    ["a.py", "def f():\n    # x = foo()\n    pass\n"],
    ["a.rb", "def f\n  # x = foo\nend\n"],
    ["a.rs", "fn f() {\n    // let x = y;\n}\n"],
    ["a.go", "func f() {\n\t// x := f()\n}\n"],
    ["a.java", "class A {\n  void f() {\n    // int x = 0;\n  }\n}\n"],
    ["a.cs", "class A {\n  void F() {\n    // var x = new Foo();\n  }\n}\n"],
    ["a.c", "void f(void) {\n  // int x = compute();\n}\n"],
    ["a.cpp", "void f() {\n  // auto x = compute();\n}\n"],
    ["a.php", "<?php\nfunction f() {\n  // $x = 1;\n}\n"],
    ["a.lua", "function f()\n  -- local x = f()\nend\n"],
    ["a.hs", "f = do\n  -- x = foo\n  pure ()\n"],
    ["a.sh", "# echo hi\n"],
  ];
  for (const [file, source] of cases) {
    it(`${file}: real commented-out code fires`, () => {
      expect(run(com001Detector, file, source)).toHaveLength(1);
    });
  }
});

describe("CQ-COM-002/003/005/006 behave the same across comment syntaxes", () => {
  it("CQ-COM-002: person-like attribution fires and prose attribution does not, in //, # and -- comments", () => {
    for (const [file, source] of [
      ["a.ts", "// Author: Jane Doe\n"],
      ["a.py", "# Author: Jane Doe\n"],
      ["a.lua", "-- Author: Jane Doe\n"],
      ["a.hs", "-- Author: Jane Doe\n"],
    ] as [string, string][]) {
      expect(run(com002Detector, file, source)).toHaveLength(1);
    }
    for (const [file, source] of [
      ["a.ts", "// Created by the agent with retry support.\n"],
      ["a.py", "# Created by `createOrReuseOddWorkspace` for every call.\n"],
      ["a.rb", "# Added by the loader during startup.\n"],
      ["a.sql", "-- Created by whichever module loads first.\n"],
    ] as [string, string][]) {
      expect(run(com002Detector, file, source)).toEqual([]);
    }
  });

  it("CQ-COM-003: uppercase markers fire, lowercase todo and slash lists do not, in //, # and -- comments", () => {
    expect(run(com003Detector, "a.rs", "/// TODO: handle empty input\n")).toHaveLength(1);
    expect(run(com003Detector, "a.py", "# TODO: handle empty input\n")).toHaveLength(1);
    expect(run(com003Detector, "a.lua", "-- TODO: handle empty input\n")).toHaveLength(1);
    expect(run(com003Detector, "a.py", "# Maintain a todo list for the status names.\n")).toEqual(
      [],
    );
    expect(run(com003Detector, "a.go", "// The vocabulary is TODO/FIXME/XXX/HACK here.\n")).toEqual(
      [],
    );
    expect(run(com003Detector, "a.hs", "{- TODO: handle empty input -}\n")).toHaveLength(1);
  });

  it("CQ-COM-005: sentence-start narration fires and modifier prose does not, in //, # and -- comments", () => {
    expect(
      run(com005Detector, "a.ts", "// Changed the parser to reject empty tokens.\n"),
    ).toHaveLength(1);
    expect(
      run(com005Detector, "a.py", "# Changed the parser to reject empty tokens.\n"),
    ).toHaveLength(1);
    expect(
      run(com005Detector, "a.lua", "-- Changed the parser to reject empty tokens.\n"),
    ).toHaveLength(1);
    expect(run(com005Detector, "a.hs", "-- Removed directory, or null when missing.\n")).toEqual(
      [],
    );
    expect(
      run(com005Detector, "a.py", "# The parser was\n# changed the tokens yesterday.\n"),
    ).toEqual([]);
    expect(
      run(
        com005Detector,
        "a.rs",
        '/// The vocabulary names "We changed the parser" and "phase 1" here.\n',
      ),
    ).toEqual([]);
  });

  it("CQ-COM-006: config keys and slash prose never qualify; stale paths fire, in any comment syntax", () => {
    expect(
      run(com006Detector, "a.py", "# Reads ctx.ui and hooks.enabled; supports read/write/edit.\n"),
    ).toEqual([]);
    expect(
      run(com006Detector, "a.rs", "// See lib/odd/odd-docs.ts for the previous layout.\n"),
    ).toHaveLength(1);
    expect(
      run(com006Detector, "a.lua", "-- Mirrors lib/shared/tui-paint.ts in this repo.\n", {
        fileExists: (path) => path === "lib/shared/tui-paint.ts",
      }),
    ).toEqual([]);
  });

  it("CQ-COM-005: a backticked session phrase does not fire in //, # and -- comments; the bare phrase does", () => {
    const quoted = "The vocabulary names a mid-sentence `previously` here.";
    expect(run(com005Detector, "a.ts", `// ${quoted}\n`)).toEqual([]);
    expect(run(com005Detector, "a.py", `# ${quoted}\n`)).toEqual([]);
    expect(run(com005Detector, "a.lua", `-- ${quoted}\n`)).toEqual([]);
    const bare = "It sorts after previously created ids, so callers stay stable.";
    expect(run(com005Detector, "a.ts", `// ${bare}\n`)).toHaveLength(1);
    expect(run(com005Detector, "a.py", `# ${bare}\n`)).toHaveLength(1);
    expect(run(com005Detector, "a.lua", `-- ${bare}\n`)).toHaveLength(1);
  });

  it("CQ-COM-004: tokens that only appear in a sibling comment in the adjacent window do not fire, in //, # and -- comments", () => {
    const adjacentBySyntax: [string, string][] = [
      [
        "a.ts",
        "commonDir: string;\n/** Canonical absolute path of the queried directory. */\ntopLevel: string;",
      ],
      [
        "a.py",
        "common_dir: str\n# Canonical absolute path of the queried directory.\ntop_level: str",
      ],
      [
        "a.lua",
        "local commonDir = ''\n-- Canonical absolute path of the queried directory.\nlocal topLevel = ''",
      ],
    ];
    for (const [file, adjacentCode] of adjacentBySyntax) {
      const prefix = file.endsWith(".ts") ? "//" : file.endsWith(".lua") ? "--" : "#";
      expect(
        run(com004Detector, file, `${prefix} Canonical absolute path of the common directory.\n`, {
          context: { adjacentCode },
        }),
        file,
      ).toEqual([]);
    }
    expect(
      run(com004Detector, "a.ts", "// retry count value\n", {
        context: { adjacentCode: "const retryCountValue = lookupRetryCountValue();" },
      }),
    ).toHaveLength(1);
  });

  it("CQ-COM-006: a bare name owned by any repo file, a dotted tool name, and external API names do not fire in any syntax", () => {
    const files = {
      "a.py": "# refused until SKILL.md was read and tools.bash ran\n",
      "skills/demo/SKILL.md": "# demo skill\n",
    };
    expect(
      run(com006Detector, "a.py", "# refused until SKILL.md was read\n", { fileTexts: files }),
    ).toEqual([]);
    const dotted =
      "// Conflicts with `tui.editor.cursorWordRight` and the `GENTLE_PI_COMMANDS_KEY` env name.\n";
    expect(
      run(com006Detector, "a.ts", dotted, {
        fileTexts: { "a.ts": dotted, "b.ts": "export const local = 1;\n" },
      }),
    ).toEqual([]);
    const toolCall = "# a merge run through a codemode `tools.bash(...)` call\n";
    expect(run(com006Detector, "a.py", toolCall, { fileTexts: { "a.py": toolCall } })).toEqual([]);
  });

  it("CQ-COM-009: planning references fire in every language's comment syntax; plain prose does not", () => {
    const hit = "Handle the empty case (S5); see PRD 4.5.1.";
    const cases: [string, string][] = [
      ["a.ts", `// ${hit}\n`],
      ["a.ts", `/* ${hit} */\n`],
      ["a.js", `/* ${hit} */\n`],
      ["a.py", `# ${hit}\n`],
      ["a.py", `"""${hit}"""\n`],
      ["a.rb", `# ${hit}\n`],
      ["a.rs", `/// ${hit}\n`],
      ["a.go", `// ${hit}\n`],
      ["a.java", `/** ${hit} */\n`],
      ["a.cs", `/// ${hit}\n`],
      ["a.c", `// ${hit}\n`],
      ["a.cpp", `/** ${hit} */\n`],
      ["a.php", `<?php\n// ${hit}\n`],
      ["a.lua", `-- ${hit}\n`],
      ["a.lua", `--[[ ${hit} ]]\n`],
      ["a.hs", `-- ${hit}\n`],
      ["a.hs", `{- ${hit} -}\n`],
      ["a.sh", `# ${hit}\n`],
      ["a.sql", `-- ${hit}\n`],
      ["a.yaml", `# ${hit}\n`],
      ["a.toml", `# ${hit}\n`],
    ];
    for (const [file, source] of cases) {
      const findings = run(com009Detector, file, source);
      expect(
        findings.map((f) => f.match),
        `${file}: ${source.trim()}`,
      ).toEqual(["(S5)", "PRD 4.5.1"]);
    }
    const prose = "Retries are capped because the server resets idle connections.";
    for (const [file, source] of [
      ["a.ts", `// ${prose}\n`],
      ["a.py", `# ${prose}\n`],
      ["a.rb", `# ${prose}\n`],
      ["a.lua", `-- ${prose}\n`],
      ["a.hs", `{- ${prose} -}\n`],
      ["a.sql", `-- ${prose}\n`],
      ["a.yaml", `# ${prose}\n`],
    ] as [string, string][]) {
      expect(run(com009Detector, file, source), file).toEqual([]);
    }
  });

  it("CQ-COM-009: a parenthesised note opening with an id list fires in every comment syntax family", () => {
    const cases: [string, string, string][] = [
      ["a.ts", "// Rows (S5 inverted): empty rows drop.\n", "(S5 inverted)"],
      ["a.js", "/* Rows (S8/C5) \u2014 shown under them. */\n", "(S8/C5)"],
      ["a.ts", "/* Audit (T12, pure core) runs here. */\n", "(T12, pure core)"],
      ["a.py", "# Adoption (I6; specs S4, S7, S10) runs.\n", "(I6; specs S4, S7, S10)"],
      ["a.rb", "# Cheap check (I6 cheap check) gates the scan.\n", "(I6 cheap check)"],
      ["a.sh", "# Directives (T9 matrix) are excluded.\n", "(T9 matrix)"],
      ["a.sql", "-- The rule is stated once (S11/S12 dedupe).\n", "(S11/S12 dedupe)"],
      ["a.lua", "--[[ Baseline (I6 baseline) stays. ]]\n", "(I6 baseline)"],
      ["a.hs", "{- Route (I3; specs S2, S3, S4, S10). -}\n", "(I3; specs S2, S3, S4, S10)"],
    ];
    for (const [file, source, expected] of cases) {
      const findings = run(com009Detector, file, source);
      expect(
        findings.map((f) => f.match),
        `${file}: ${source.trim()}`,
      ).toEqual([expected]);
    }
  });

  it("CQ-COM-009: ODD-prefixed ids fire per language and CQ-COM-005 no longer claims ODD T3", () => {
    expect(run(com009Detector, "a.ts", "// Enabled under ODD T3 for legacy hosts.\n")).toHaveLength(
      1,
    );
    expect(run(com009Detector, "a.py", "# Enabled under ODD T3 for legacy hosts.\n")).toHaveLength(
      1,
    );
    expect(run(com005Detector, "a.ts", "// Enabled under ODD T3 for legacy hosts.\n")).toEqual([]);
    expect(run(com005Detector, "a.py", "# Enabled under ODD T3 for legacy hosts.\n")).toEqual([]);
  });

  it("CQ-COM-006: the symbol check abstains without fileTexts in any syntax", () => {
    const source = "func f() {\n\t// Delegates to `normalizeTokens` here.\n}\n";
    expect(run(com006Detector, "a.go", source, { readFile: () => source })).toEqual([]);
    expect(
      run(com006Detector, "a.go", source, {
        readFile: () => source,
        fileTexts: { "a.go": source, "b.go": "package x\nvar normalizeTokens int\n" },
      }),
    ).toEqual([]);
  });
});

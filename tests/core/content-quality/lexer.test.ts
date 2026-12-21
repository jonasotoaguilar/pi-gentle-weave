import { describe, expect, it } from "vitest";
import { profileForPath } from "../../../lib/content-quality/extract/languages.ts";
import { scan } from "../../../lib/content-quality/extract/lexer.ts";

function mustProfile(path: string) {
  const profile = profileForPath(path);
  if (profile === null) throw new Error(`no profile for ${path}`);
  return profile;
}

describe("lexer: TypeScript/JavaScript", () => {
  const source = [
    "// header comment",
    "/** Adds numbers.",
    " * @param a first value",
    " */",
    "export function add(a: number, b: number): number {",
    '  // inner "quoted" comment',
    '  const s = "not // a comment";',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional template literal fixture
    '  const t = `tpl ${fn("inner")} end`; // trailing words',
    "  return a + b; /* block words */",
    "}",
    "",
  ].join("\n");

  it("extracts comments with decoration stripped and correct lines", () => {
    const { comments } = scan(mustProfile("math.ts"), source);
    expect(comments.map((c) => c.text)).toEqual([
      "header comment",
      "Adds numbers.\n@param a first value",
      'inner "quoted" comment',
      "trailing words",
      "block words",
    ]);
    expect(comments.map((c) => c.form)).toEqual(["line", "doc-block", "line", "line", "block"]);
    expect(comments[0]?.startLine).toBe(1);
    expect(comments[1]?.startLine).toBe(2);
    expect(comments[1]?.endLine).toBe(4);
    for (const comment of comments) {
      expect(source.slice(comment.startOffset, comment.endOffset)).toContain(
        comment.text.split("\n")[0]?.slice(0, 6),
      );
    }
  });

  it("extracts strings including template interpolation and nested strings", () => {
    const { strings } = scan(mustProfile("math.ts"), source);
    expect(strings.map((s) => s.text)).toEqual([
      "not // a comment",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: expected template text
      'tpl ${fn("inner")} end',
      "inner",
    ]);
    const template = strings[1];
    expect(template?.quoteKind).toBe("template");
    expect(template?.hasInterpolation).toBe(true);
    expect(template?.multiline).toBe(true);
    expect(strings[0]?.hasInterpolation).toBe(false);
    expect(strings[0]?.startLine).toBe(7);
  });

  it("does not confuse regex literals with comments, nor division with regex", () => {
    const js = [
      "const re = /a\\/\\/b/g; // real comment here",
      "const q = total / count / 2;",
      'const s = "after regex";',
      "",
    ].join("\n");
    const { comments, strings } = scan(mustProfile("util.js"), js);
    expect(comments.map((c) => c.text)).toEqual(["real comment here"]);
    expect(strings.map((s) => s.text)).toEqual(["after regex"]);
  });

  it("classifies a doc-line comment per line", () => {
    const { comments } = scan(
      mustProfile("a.ts"),
      "/// First doc line\n/// Second doc line\nconst x = 1;\n",
    );
    expect(comments.map((c) => c.form)).toEqual(["doc-line", "doc-line"]);
    expect(comments.map((c) => c.text)).toEqual(["First doc line", "Second doc line"]);
  });
});

describe("lexer: Python", () => {
  const source = [
    '"""Module docstring here.',
    "",
    "More details follow.",
    '"""',
    "def greet(name):",
    '    """Greet someone by name."""',
    '    x = "a # not a comment"  # real comment',
    "    y = '''triple quoted",
    "        assigned text'''",
    "    return x",
    "",
  ].join("\n");

  it("extracts triple-quoted docstrings at statement start", () => {
    const { strings } = scan(mustProfile("app.py"), source);
    const docstrings = strings.filter((s) => s.isDocstring);
    expect(docstrings).toHaveLength(2);
    expect(docstrings[0]?.text).toContain("Module docstring here.");
    expect(docstrings[1]?.text).toBe("Greet someone by name.");
    const assigned = strings.find((s) => s.text.includes("assigned text"));
    expect(assigned?.isDocstring).toBe(false);
    expect(assigned?.multiline).toBe(true);
  });

  it("never treats # inside a string as a comment", () => {
    const { comments, strings } = scan(mustProfile("app.py"), source);
    expect(comments.map((c) => c.text)).toEqual(["real comment"]);
    expect(strings.map((s) => s.text)).toContain("a # not a comment");
  });

  it("detects f-string interpolation", () => {
    const { strings } = scan(mustProfile("app.py"), 'msg = f"hello {name} there"\n');
    expect(strings[0]?.text).toBe("hello {name} there");
    expect(strings[0]?.hasInterpolation).toBe(true);
  });
});

describe("lexer: Go and Rust raw strings, nested blocks", () => {
  it("extracts Go backtick raw strings without comment confusion", () => {
    const source = [
      "package main",
      "",
      "// Doc for Greet.",
      "func Greet() {",
      "\ts := `raw // not a comment",
      "second line`",
      "\t_ = s",
      "}",
      "",
    ].join("\n");
    const { comments, strings } = scan(mustProfile("main.go"), source);
    expect(comments.map((c) => c.text)).toEqual(["Doc for Greet."]);
    expect(strings[0]?.text).toBe("raw // not a comment\nsecond line");
    expect(strings[0]?.multiline).toBe(true);
  });

  it("handles nested Rust block comments and raw strings, skipping char literals", () => {
    const source = [
      "/* outer /* inner */ still a comment */",
      'fn main() { let s = r#"raw " // not a comment "#; let c = \'x\'; }',
      "/// Doc line here",
      "fn helper() {}",
      "",
    ].join("\n");
    const { comments, strings } = scan(mustProfile("lib.rs"), source);
    expect(comments[0]?.text).toContain("still a comment");
    expect(comments[0]?.form).toBe("block");
    expect(strings.map((s) => s.text)).toEqual(['raw " // not a comment ']);
    expect(comments.map((c) => c.form)).toContain("doc-line");
  });
});

describe("lexer: shell", () => {
  it("extracts shell comments and quoted strings", () => {
    const source = "# shell header comment\necho \"hi # not a comment\"\nname='single quoted'\n";
    const { comments, strings } = scan(mustProfile("run.sh"), source);
    expect(comments.map((c) => c.text)).toEqual(["shell header comment"]);
    expect(strings.map((s) => s.text)).toEqual(["hi # not a comment", "single quoted"]);
  });
});

describe("language registry", () => {
  it("returns null for unknown extensions and basenames", () => {
    expect(profileForPath("data.xyz")).toBeNull();
    expect(profileForPath("no-such-buildfile")).toBeNull();
    // Makefile is now an explicit basename profile, not an unknown.
    expect(profileForPath("Makefile")).not.toBeNull();
  });

  it("covers the required extensions", () => {
    for (const name of [
      "a.tsx",
      "a.jsx",
      "a.mjs",
      "a.cjs",
      "a.py",
      "a.go",
      "a.rs",
      "a.java",
      "a.c",
      "a.cpp",
      "a.h",
      "a.cs",
      "a.kt",
      "a.swift",
      "a.kts",
      "a.sh",
      "a.bash",
      "a.zsh",
    ]) {
      expect(profileForPath(name), name).not.toBeNull();
    }
  });
});

describe("lexer: heredocs and zero-hash raw strings", () => {
  it("masks a shell heredoc body so # inside it is not a comment", () => {
    const source = [
      "cat <<'EOF'",
      "# not a comment",
      "echo done",
      "EOF",
      "# real comment",
      "",
    ].join("\n");
    const { comments, strings } = scan(mustProfile("deploy.sh"), source);
    expect(comments.map((c) => c.text)).toEqual(["real comment"]);
    expect(strings.map((entry) => entry.text)).toEqual(["# not a comment\necho done\n"]);
  });

  it("masks indented shell heredoc terminators and fails open without a terminator", () => {
    const indented = ["cat <<-EOF", "# not a comment", "\tEOF", "# real comment", ""].join("\n");
    expect(scan(mustProfile("a.sh"), indented).comments.map((c) => c.text)).toEqual([
      "real comment",
    ]);
    const arithmetic = ["x=$((a << b))", "# real comment", ""].join("\n");
    expect(scan(mustProfile("a.sh"), arithmetic).comments.map((c) => c.text)).toEqual([
      "real comment",
    ]);
  });

  it("masks PHP heredoc bodies inside php regions", () => {
    const source = [
      "<?php",
      "$sql = <<<SQL",
      "// not a comment",
      "SELECT 1",
      "SQL;",
      "// real comment",
      "",
    ].join("\n");
    const { comments } = scan(mustProfile("a.php"), source);
    expect(comments.map((c) => c.text)).toEqual(["real comment"]);
  });

  it("masks Ruby and Perl heredoc bodies", () => {
    const ruby = ["text = <<~SQL", "# not a comment", "SQL", "# real comment", ""].join("\n");
    expect(scan(mustProfile("a.rb"), ruby).comments.map((c) => c.text)).toEqual(["real comment"]);
    const perl = ["my $s = <<'EOF';", "# not a comment", "EOF", "# real comment", ""].join("\n");
    expect(scan(mustProfile("a.pl"), perl).comments.map((c) => c.text)).toEqual(["real comment"]);
  });

  it('masks Rust r"..." raw strings without hashes', () => {
    const source = ['fn main() { let a = r"raw // not a comment"; // real comment', "}", ""].join(
      "\n",
    );
    const { comments, strings } = scan(mustProfile("a.rs"), source);
    expect(comments.map((c) => c.text)).toEqual(["real comment"]);
    expect(strings.map((entry) => entry.text)).toEqual(["raw // not a comment"]);
  });
});

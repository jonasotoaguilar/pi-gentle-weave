import { describe, expect, it } from "vitest";
import {
  LANGUAGE_PROFILES,
  profileForPath,
} from "../../../lib/content-quality/extract/languages.ts";
import { scan } from "../../../lib/content-quality/extract/lexer.ts";

function mustProfile(path: string) {
  const profile = profileForPath(path);
  if (profile === null) throw new Error(`no profile for ${path}`);
  return profile;
}

function commentsOf(path: string, source: string) {
  return scan(mustProfile(path), source).comments;
}

function stringsOf(path: string, source: string) {
  return scan(mustProfile(path), source).strings;
}

describe("language registry", () => {
  it("declares at least 24 explicit profiles with unique ids", () => {
    expect(LANGUAGE_PROFILES.length).toBeGreaterThanOrEqual(24);
    const ids = LANGUAGE_PROFILES.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const profile of LANGUAGE_PROFILES) {
      expect(
        profile.extensions.length + (profile.basenames?.length ?? 0),
        profile.id,
      ).toBeGreaterThan(0);
      expect(profile.declarationKeywords, profile.id).toBeDefined();
      expect(
        profile.lineCommentPrefixes.length + profile.blockComments.length,
        profile.id,
      ).toBeGreaterThan(0);
    }
  });

  it("resolves basenames for Dockerfile/Makefile/Containerfile at any depth", () => {
    expect(mustProfile("Dockerfile").id).toBe("dockerfile");
    expect(mustProfile("src/Containerfile").id).toBe("dockerfile");
    expect(mustProfile("Makefile").id).toBe("makefile");
    expect(mustProfile("sub/dir/Makefile").id).toBe("makefile");
    expect(profileForPath("no-such-language")).toBeNull();
  });

  it("resolves representative extensions case-insensitively", () => {
    for (const name of [
      "a.TS",
      "a.tsx",
      "a.mjs",
      "a.cjs",
      "a.py",
      "a.go",
      "a.rs",
      "a.java",
      "a.kt",
      "a.cs",
      "a.c",
      "a.cpp",
      "a.hpp",
      "a.swift",
      "a.php",
      "a.rb",
      "a.lua",
      "a.sh",
      "a.bash",
      "a.zsh",
      "a.sql",
      "a.yml",
      "a.yaml",
      "a.toml",
      "a.html",
      "a.xml",
      "a.css",
      "a.scss",
      "a.dart",
      "a.ex",
      "a.exs",
      "a.scala",
      "a.pl",
      "a.pm",
      "a.R",
      "a.hs",
      "a.ml",
      "a.mli",
      "a.ps1",
      "a.clj",
      "a.zig",
      "a.jl",
      "a.m",
      "a.mm",
      "a.tf",
      "a.hcl",
      "a.nix",
      "a.ini",
      "a.mk",
    ]) {
      expect(profileForPath(name), name).not.toBeNull();
    }
  });

  it("keeps profiles per-language instead of one coarse C-like bucket", () => {
    const ids = new Set(LANGUAGE_PROFILES.map((p) => p.id));
    for (const id of ["java", "kotlin", "csharp", "c", "cpp", "swift", "scala"]) {
      expect(ids.has(id), id).toBe(true);
    }
    expect(ids.has("c-like")).toBe(false);
    expect(mustProfile("a.java").id).not.toBe(mustProfile("a.cs").id);
  });
});

describe("lexer matrix: line/block/doc comments and string protection", () => {
  it("Java: Javadoc block, line comment, quote inside comment, comment token inside string", () => {
    const src =
      '/** Adds one.\n * @param x value\n */\nclass A { String s = "// not a comment"; /* block */ }\n// said "hi" there\n';
    const { comments, strings } = scan(mustProfile("A.java"), src);
    expect(comments.map((c) => c.form)).toEqual(["doc-block", "block", "line"]);
    expect(comments.map((c) => c.text)).toEqual([
      "Adds one.\n@param x value",
      "block",
      'said "hi" there',
    ]);
    expect(strings.map((s) => s.text)).toContain("// not a comment");
    expect(comments[0]?.startLine).toBe(1);
    expect(comments[0]?.endLine).toBe(3);
    expect(src.slice(comments[0]?.startOffset, comments[0]?.endOffset)).toContain("/**");
  });

  it("C#: /// doc lines, verbatim string with doubled quote and comment token inside", () => {
    const src =
      '/// Adds one.\n/// Returns the value.\nclass A { string s = @"say ""hi"" // nope"; } // real\n';
    const { comments, strings } = scan(mustProfile("A.cs"), src);
    expect(comments.map((c) => c.form)).toEqual(["doc-line", "doc-line", "line"]);
    expect(comments.map((c) => c.text)).toEqual(["Adds one.", "Returns the value.", "real"]);
    expect(strings.map((s) => s.text)).toContain('say ""hi"" // nope');
  });

  it("Kotlin: nested block comments, KDoc, triple-quoted raw string", () => {
    const src =
      '/** KDoc here. */\nfun f() { val s = """raw // nope }"""; /* outer /* inner */ tail */ }\n';
    const { comments, strings } = scan(mustProfile("A.kt"), src);
    expect(comments[0]?.form).toBe("doc-block");
    expect(comments[1]?.text).toContain("tail");
    expect(strings.map((s) => s.text)).toContain("raw // nope }");
  });

  it("Swift: nested blocks, /// docs, triple-quoted string", () => {
    const src = '/// Swift doc.\nfunc f() { let s = """multi // nope"""; /* a /* b */ c */ }\n';
    const { comments, strings } = scan(mustProfile("A.swift"), src);
    expect(comments.map((c) => c.form)).toEqual(["doc-line", "block"]);
    expect(comments[1]?.text).toContain("c");
    expect(strings.map((s) => s.text)).toContain("multi // nope");
  });

  it("C++: raw string, char literal quote, Doxygen ///", () => {
    const src = '/// Doxygen line.\nconst char* s = R"(raw // nope " )"; char q = \'"\'; // tail\n';
    const { comments, strings } = scan(mustProfile("a.cpp"), src);
    expect(comments.map((c) => c.text)).toEqual(["Doxygen line.", "tail"]);
    expect(strings.map((s) => s.text)).toContain('raw // nope " ');
  });

  it("C: char literal '\"' never opens a string, block and line comments", () => {
    const src = '/* block words */\nchar q = \'"\'; // after\nchar* s = "// inside";\n';
    const { comments, strings } = scan(mustProfile("a.c"), src);
    expect(comments.map((c) => c.text)).toEqual(["block words", "after"]);
    expect(strings.map((s) => s.text)).toEqual(["// inside"]);
  });

  it("PHP: DocBlock, #, //, and inline HTML outside <?php is not scanned", () => {
    const src = [
      "<p>Not PHP // not a comment at all</p>",
      "<?php",
      "/** PHPDoc here. */",
      "function f() { $s = '// nope'; }",
      "# hash comment",
      "// slash comment",
      "/* block comment */",
      "?>",
      "<p><!-- html words --> still text</p>",
      "",
    ].join("\n");
    const { comments, strings } = scan(mustProfile("a.php"), src);
    expect(comments.map((c) => c.text)).toEqual([
      "PHPDoc here.",
      "hash comment",
      "slash comment",
      "block comment",
    ]);
    expect(comments[0]?.form).toBe("doc-block");
    expect(strings.map((s) => s.text)).toContain("// nope");
    expect(comments[0]?.startLine).toBe(3);
  });

  it("Ruby: =begin/=end block at line start, # line, interpolation string", () => {
    const src = '=begin\nLong explanation.\n=end\n# line comment\ndef f = "hi #{name} // nope"\n';
    const { comments, strings } = scan(mustProfile("a.rb"), src);
    expect(comments.map((c) => c.text)).toEqual(["Long explanation.", "line comment"]);
    expect(comments[0]?.startLine).toBe(1);
    expect(comments[0]?.endLine).toBe(3);
    expect(strings[0]?.text).toContain("// nope");
    expect(strings[0]?.hasInterpolation).toBe(true);
  });

  it("Lua: long-bracket comments at two levels and long-bracket strings", () => {
    const src =
      '--[[ long\nblock ]]\n--[==[ deeper ]=] tail ]==]\n-- plain\nlocal s = [[str // nope]]\nlocal t = "-- nope"\n';
    const { comments, strings } = scan(mustProfile("a.lua"), src);
    expect(comments.map((c) => c.text)).toEqual(["long\nblock", "deeper ]=] tail", "plain"]);
    expect(strings.map((s) => s.text)).toEqual(["str // nope", "-- nope"]);
    expect(comments[0]?.endLine).toBe(2);
  });

  it("SQL: -- and /* */ comments, '' escaped quote inside string", () => {
    const src = "-- select everything\nSELECT 'it''s // nope' /* block */ FROM t;\n";
    const { comments, strings } = scan(mustProfile("a.sql"), src);
    expect(comments.map((c) => c.text)).toEqual(["select everything", "block"]);
    expect(strings.map((s) => s.text)).toEqual(["it''s // nope"]);
  });

  it("PowerShell: <# #> nested block, # line, string protection", () => {
    const src = '<# outer <# inner #> still outer #>\n# line comment\n$s = "<# nope #>"\n';
    const { comments, strings } = scan(mustProfile("a.ps1"), src);
    expect(comments.map((c) => c.text)).toEqual(["outer <# inner #> still outer", "line comment"]);
    expect(strings.map((s) => s.text)).toEqual(["<# nope #>"]);
  });

  it("HTML/XML: <!-- --> comments, attribute strings are not comments", () => {
    const src = '<div title="<!-- not a comment -->"><!-- real words --></div>\n';
    const { comments, strings } = scan(mustProfile("a.html"), src);
    expect(comments.map((c) => c.text)).toEqual(["real words"]);
    expect(strings.map((s) => s.text)).toContain("<!-- not a comment -->");
    expect(commentsOf("a.xml", "<!-- xml words -->\n<root/>\n").map((c) => c.text)).toEqual([
      "xml words",
    ]);
  });

  it("Haskell: nested {- -}, Haddock -- | and {- | -}", () => {
    const src =
      "-- | Haddock line.\nfoo :: Int\n{- a {- b -} c -}\n{-| Haddock block. -}\ndata T = T\n";
    const { comments } = scan(mustProfile("a.hs"), src);
    expect(comments.map((c) => c.form)).toEqual(["doc-line", "block", "doc-block"]);
    expect(comments[1]?.text).toContain("c");
    expect(comments[2]?.text).toContain("Haddock block.");
  });

  it("OCaml: nested (* *) blocks and (** *) doc comment", () => {
    const src = "(** Doc text here. *)\nlet f x = x (* outer (* inner *) tail *)\n";
    const { comments } = scan(mustProfile("a.ml"), src);
    expect(comments.map((c) => c.form)).toEqual(["doc-block", "block"]);
    expect(comments[1]?.text).toContain("tail");
  });

  it("Julia: nested #= =# blocks, # line, triple-quoted string protection", () => {
    const src = '#= outer #= inner =# tail =#\n# line comment\ns = """text # nope"""\n';
    const { comments, strings } = scan(mustProfile("a.jl"), src);
    expect(comments.map((c) => c.text)).toEqual(["outer #= inner =# tail", "line comment"]);
    expect(strings[0]?.text).toContain("text # nope");
  });

  it("YAML/TOML/INI/Dockerfile/Makefile: #-style and ;-style line comments, strings protected", () => {
    expect(
      commentsOf("a.yaml", '# yaml words\nkey: "# not a comment"\n').map((c) => c.text),
    ).toEqual(["yaml words"]);
    expect(stringsOf("a.yaml", 'key: "# not a comment"\n').map((s) => s.text)).toEqual([
      "# not a comment",
    ]);
    expect(
      commentsOf("a.toml", "# toml words\nk = '# not a comment'\n").map((c) => c.text),
    ).toEqual(["toml words"]);
    expect(
      commentsOf("a.ini", "; ini words\nk = v ; trailing words\n").map((c) => c.text),
    ).toContain("ini words");
    expect(
      commentsOf("Dockerfile", "# base image words\nFROM alpine\n").map((c) => c.text),
    ).toEqual(["base image words"]);
    expect(commentsOf("Makefile", "# build words\nall: build\n").map((c) => c.text)).toEqual([
      "build words",
    ]);
  });

  it("Scala, Dart, Clojure, Zig, Perl, R, Nix, HCL, CSS: basic comment forms per profile", () => {
    expect(commentsOf("a.scala", "// scala words\n/* block */\n").map((c) => c.text)).toEqual([
      "scala words",
      "block",
    ]);
    expect(commentsOf("a.dart", "/// Dart doc.\n// plain\n").map((c) => c.form)).toEqual([
      "doc-line",
      "line",
    ]);
    expect(commentsOf("a.clj", ";; clj words\n; more words\n").map((c) => c.text)).toEqual([
      "clj words",
      "more words",
    ]);
    expect(commentsOf("a.zig", "// zig words\n/// Zig doc.\n").map((c) => c.form)).toEqual([
      "line",
      "doc-line",
    ]);
    expect(commentsOf("a.pl", "# perl words\n").map((c) => c.text)).toEqual(["perl words"]);
    expect(commentsOf("a.R", "#' Roxygen doc.\n# plain words\n").map((c) => c.form)).toEqual([
      "doc-line",
      "line",
    ]);
    expect(commentsOf("a.nix", "# nix words\n/* block */\n").map((c) => c.text)).toEqual([
      "nix words",
      "block",
    ]);
    expect(
      commentsOf("a.tf", "# tf words\n// more words\n/* block */\n").map((c) => c.text),
    ).toEqual(["tf words", "more words", "block"]);
    expect(commentsOf("a.scss", "/* scss words */\n// line words\n").map((c) => c.text)).toEqual([
      "scss words",
      "line words",
    ]);
    expect(commentsOf("a.css", "/* css words */\n").map((c) => c.text)).toEqual(["css words"]);
  });

  it("Elixir: # comments, @doc triple-quoted string marked as docstring", () => {
    const src = '# module words\n@doc """Does a thing."""\ndef f, do: :ok\n';
    const { comments, strings } = scan(mustProfile("a.ex"), src);
    expect(comments.map((c) => c.text)).toEqual(["module words"]);
    const doc = strings.find((s) => s.text === "Does a thing.");
    expect(doc?.isDocstring).toBe(true);
  });

  it("Objective-C: //, /* */, strings", () => {
    const src = '// objc words\n/* block */\nNSString *s = @"// nope";\n';
    const { comments, strings } = scan(mustProfile("a.m"), src);
    expect(comments.map((c) => c.text)).toEqual(["objc words", "block"]);
    expect(strings.map((s) => s.text)).toContain("// nope");
  });

  it("Lua --- doc prefix is a doc-line form", () => {
    const { comments } = scan(
      mustProfile("a.lua"),
      "--- Adds one.\nfunction f(x) return x + 1 end\n",
    );
    expect(comments[0]?.form).toBe("doc-line");
    expect(comments[0]?.text).toBe("Adds one.");
  });

  it("reports 1-based lines and offsets spanning the full comment", () => {
    const src = "code();\n\n// offset words\nnext();\n";
    const [comment] = commentsOf("a.go", src);
    expect(comment?.startLine).toBe(3);
    expect(src.slice(comment?.startOffset, comment?.endOffset)).toBe("// offset words");
  });
});

/**
 * Explicit per-language profiles for the lexical scanner (proposal section 4.2, T9): the
 * only place that knows a language's comment and string syntax. The lexer is driven purely
 * by these profiles, so a new language is data, not new scanning code. An unknown
 * extension (and no basename match) yields `null` and the caller skips the file.
 *
 * Each profile declares: extensions (and basenames where the file kind has none),
 * line-comment prefixes, block-comment forms with `nestable`, string forms (quote,
 * multiline, raw, interpolation marker, escape rule), doc-comment forms, whether
 * statement-start triple-quoted strings are docstrings, and the declaration-keyword set
 * the classifier uses for doc-comment attachment. The `family` field is the profile id
 * itself (kept for source compatibility); detection keys off `id` and the flags below.
 */

import type { StringQuoteKind } from "./types.ts";

export type LanguageId =
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "csharp"
  | "c"
  | "cpp"
  | "swift"
  | "php"
  | "ruby"
  | "lua"
  | "shell"
  | "sql"
  | "yaml"
  | "toml"
  | "html"
  | "css"
  | "dart"
  | "elixir"
  | "scala"
  | "perl"
  | "r"
  | "haskell"
  | "ocaml"
  | "powershell"
  | "clojure"
  | "zig"
  | "julia"
  | "objc"
  | "hcl"
  | "nix"
  | "ini"
  | "dockerfile"
  | "makefile";

export type LanguageFamily = LanguageId;

export interface BlockCommentDef {
  open: string;
  close: string;
  nestable: boolean;
}

/** A block comment delimited by whole lines (Ruby `=begin`/`=end`, Perl POD `=…`/`=cut`). */
export interface LineBlockCommentDef {
  open: string;
  close: string;
}

export type DocCommentDef =
  | { form: "block-leading"; opener: string }
  | { form: "line-prefix"; prefix: string };

export type StringEscapeRule = "backslash" | "none" | "double-single" | "double-double";

export interface StringDef {
  quote: string;
  kind: StringQuoteKind;
  multiline: boolean;
  raw: boolean;
  /** Interpolation marker shape: `"${}"`, `"{}"` (f-strings), `"#{}"`, or `""` for none. */
  interpolation: string;
  /** Closing delimiter when it differs from the opening quote (e.g. C# `@"..."`). */
  close?: string;
  /** How an embedded quote is escaped; defaults to backslash for non-raw strings. */
  escape?: StringEscapeRule;
}

export type SymbolEndStrategy = "braces" | "indent" | "end-keyword" | "line";

export interface LanguageProfile {
  id: string;
  family: LanguageFamily;
  extensions: readonly string[];
  /** Exact basenames (any directory, case-insensitive) for extensionless file kinds. */
  basenames?: readonly string[];
  lineCommentPrefixes: readonly string[];
  blockComments: readonly BlockCommentDef[];
  /** Whole-line delimited block comments (Ruby `=begin`/`=end`, Perl POD). */
  lineBlockComments?: readonly LineBlockCommentDef[];
  docComments: readonly DocCommentDef[];
  strings: readonly StringDef[];
  /** Keywords that start a declaration for doc-comment attachment (classifier). */
  declarationKeywords: readonly string[];
  /** End-of-symbol strategy used by the symbol scanner to bound a declaration range. */
  symbolEndStrategy?: SymbolEndStrategy;
  /** Doc convention name reported on docstring items (`jsdoc`, `pep257`, `rustdoc`, ...). */
  docConvention?: string;
  /** True when regex literals need the division heuristic (JavaScript family). */
  regexLiteral?: boolean;
  /** True when a plain leading line-comment group is the doc convention (Go). */
  attachedLineCommentsAreDoc?: boolean;
  /** True for Python: a triple-quoted string at statement start is a docstring. */
  statementDocstringStrings?: boolean;
  /** True for Julia: a bare triple-quoted string on its own line is a docstring. */
  bareTripleDocstrings?: boolean;
  /** Decorator lines whose following string is a docstring (Elixir `@doc`, `@moduledoc`). */
  docstringMarkers?: readonly string[];
  /** Doc-line prefixes that document the enclosing file/module by themselves (Rust `//!`). */
  innerDocLinePrefixes?: readonly string[];
  /** True when `'x'`-style char literals must be consumed without opening a string. */
  charLiterals?: boolean;
  /** True when C++ raw strings `R"delim(...)delim"` need the dedicated scanner. */
  cppRawStrings?: boolean;
  /** True for PHP: comments/strings are only scanned inside `<?php` / `<?=` tags. */
  phpContext?: boolean;
  /** True for Lua-style long brackets `--[[ ]]`, `--[==[ ]==]`, `[[ ]]` at any level. */
  longBrackets?: boolean;
  /** True when shell/PHP/Perl/Ruby heredoc bodies are masked until their closing tag. */
  heredocs?: boolean;
}

const dq = (extra: Partial<StringDef> = {}): StringDef => ({
  quote: '"',
  kind: "double",
  multiline: false,
  raw: false,
  interpolation: "",
  ...extra,
});
const sq = (extra: Partial<StringDef> = {}): StringDef => ({
  quote: "'",
  kind: "single",
  multiline: false,
  raw: false,
  interpolation: "",
  ...extra,
});
const block = (open: string, close: string, nestable = false): BlockCommentDef => ({
  open,
  close,
  nestable,
});
const DOC_BLOCK_STAR: readonly DocCommentDef[] = [{ form: "block-leading", opener: "/**" }];

const TYPESCRIPT: LanguageProfile = {
  id: "typescript",
  symbolEndStrategy: "braces",
  family: "typescript",
  extensions: ["ts", "tsx", "mts", "cts"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [...DOC_BLOCK_STAR, { form: "line-prefix", prefix: "///" }],
  strings: [
    dq(),
    sq(),
    { quote: "`", kind: "template", multiline: true, raw: false, interpolation: "${}" },
  ],
  declarationKeywords: [
    "export",
    "declare",
    "abstract",
    "class",
    "interface",
    "enum",
    "type",
    "namespace",
    "function",
    "const",
    "let",
    "var",
    "async",
  ],
  docConvention: "tsdoc",
  regexLiteral: true,
};

const JAVASCRIPT: LanguageProfile = {
  id: "javascript",
  symbolEndStrategy: "braces",
  family: "javascript",
  extensions: ["js", "jsx", "mjs", "cjs"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [...DOC_BLOCK_STAR],
  strings: [
    dq(),
    sq(),
    { quote: "`", kind: "template", multiline: true, raw: false, interpolation: "${}" },
  ],
  declarationKeywords: ["export", "class", "function", "const", "let", "var", "async"],
  docConvention: "jsdoc",
  regexLiteral: true,
};

const PYTHON: LanguageProfile = {
  id: "python",
  symbolEndStrategy: "indent",
  family: "python",
  extensions: ["py", "pyi"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "{}" },
    { quote: "'''", kind: "triple-single", multiline: true, raw: false, interpolation: "{}" },
    dq({ interpolation: "{}" }),
    sq({ interpolation: "{}" }),
  ],
  declarationKeywords: ["def", "class", "async"],
  docConvention: "pep257",
  statementDocstringStrings: true,
};

const GO: LanguageProfile = {
  id: "go",
  symbolEndStrategy: "braces",
  family: "go",
  extensions: ["go"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [],
  strings: [dq(), { quote: "`", kind: "backtick", multiline: true, raw: true, interpolation: "" }],
  declarationKeywords: ["func", "type", "var", "const", "package"],
  docConvention: "godoc",
  attachedLineCommentsAreDoc: true,
  charLiterals: true,
};

const RUST: LanguageProfile = {
  id: "rust",
  symbolEndStrategy: "braces",
  family: "rust",
  extensions: ["rs"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/", true)],
  docComments: [
    { form: "line-prefix", prefix: "///" },
    { form: "line-prefix", prefix: "//!" },
    { form: "block-leading", opener: "/**" },
    { form: "block-leading", opener: "/*!" },
  ],
  strings: [dq()],
  declarationKeywords: [
    "pub",
    "fn",
    "struct",
    "enum",
    "trait",
    "type",
    "impl",
    "mod",
    "const",
    "static",
    "async",
    "unsafe",
  ],
  docConvention: "rustdoc",
  innerDocLinePrefixes: ["//!", "/*!"],
  charLiterals: true,
};

const JAVA: LanguageProfile = {
  id: "java",
  symbolEndStrategy: "braces",
  family: "java",
  extensions: ["java"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [...DOC_BLOCK_STAR],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "" },
    dq(),
  ],
  declarationKeywords: [
    "public",
    "private",
    "protected",
    "static",
    "final",
    "abstract",
    "class",
    "interface",
    "enum",
    "record",
    "sealed",
    "void",
    "int",
    "long",
  ],
  docConvention: "javadoc",
  charLiterals: true,
};

const KOTLIN: LanguageProfile = {
  id: "kotlin",
  symbolEndStrategy: "braces",
  family: "kotlin",
  extensions: ["kt", "kts"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/", true)],
  docComments: [...DOC_BLOCK_STAR],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: true, interpolation: "" },
    dq({ interpolation: "${}" }),
  ],
  declarationKeywords: [
    "public",
    "private",
    "protected",
    "internal",
    "open",
    "override",
    "suspend",
    "abstract",
    "final",
    "data",
    "sealed",
    "class",
    "interface",
    "object",
    "enum",
    "fun",
    "val",
    "var",
    "typealias",
  ],
  docConvention: "kdoc",
  charLiterals: true,
};

const CSHARP: LanguageProfile = {
  id: "csharp",
  symbolEndStrategy: "braces",
  family: "csharp",
  extensions: ["cs"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [{ form: "line-prefix", prefix: "///" }],
  strings: [
    {
      quote: '@$"',
      kind: "raw",
      multiline: false,
      raw: true,
      interpolation: "{}",
      close: '"',
      escape: "double-double",
    },
    {
      quote: '$@"',
      kind: "raw",
      multiline: false,
      raw: true,
      interpolation: "{}",
      close: '"',
      escape: "double-double",
    },
    {
      quote: '@"',
      kind: "raw",
      multiline: false,
      raw: true,
      interpolation: "",
      close: '"',
      escape: "double-double",
    },
    dq({ interpolation: "{}" }),
  ],
  declarationKeywords: [
    "public",
    "private",
    "protected",
    "internal",
    "static",
    "abstract",
    "virtual",
    "override",
    "sealed",
    "class",
    "interface",
    "struct",
    "enum",
    "record",
    "delegate",
    "event",
    "void",
    "async",
    "const",
  ],
  docConvention: "xmldoc",
  charLiterals: true,
};

const C: LanguageProfile = {
  id: "c",
  symbolEndStrategy: "braces",
  family: "c",
  extensions: ["c", "h"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [
    ...DOC_BLOCK_STAR,
    { form: "line-prefix", prefix: "///" },
    { form: "line-prefix", prefix: "//!" },
  ],
  strings: [dq(), sq()],
  declarationKeywords: [
    "struct",
    "union",
    "enum",
    "typedef",
    "extern",
    "static",
    "const",
    "void",
    "int",
  ],
  docConvention: "doxygen",
  charLiterals: true,
};

const CPP: LanguageProfile = {
  id: "cpp",
  symbolEndStrategy: "braces",
  family: "cpp",
  extensions: ["cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "h++"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [
    ...DOC_BLOCK_STAR,
    { form: "line-prefix", prefix: "///" },
    { form: "line-prefix", prefix: "//!" },
  ],
  strings: [dq(), sq()],
  declarationKeywords: [
    "class",
    "struct",
    "union",
    "enum",
    "namespace",
    "template",
    "public",
    "private",
    "protected",
    "static",
    "virtual",
    "explicit",
    "friend",
    "typedef",
    "using",
    "void",
    "int",
  ],
  docConvention: "doxygen",
  charLiterals: true,
  cppRawStrings: true,
};

const SWIFT: LanguageProfile = {
  id: "swift",
  symbolEndStrategy: "braces",
  family: "swift",
  extensions: ["swift"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/", true)],
  docComments: [
    { form: "line-prefix", prefix: "///" },
    { form: "block-leading", opener: "/**" },
  ],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "\\()" },
    dq({ interpolation: "\\()" }),
  ],
  declarationKeywords: [
    "public",
    "private",
    "protected",
    "internal",
    "fileprivate",
    "open",
    "final",
    "static",
    "class",
    "struct",
    "enum",
    "actor",
    "protocol",
    "extension",
    "func",
    "var",
    "let",
    "typealias",
    "associatedtype",
  ],
  docConvention: "swift-markup",
};

const PHP: LanguageProfile = {
  id: "php",
  symbolEndStrategy: "braces",
  family: "php",
  extensions: ["php"],
  lineCommentPrefixes: ["//", "#"],
  blockComments: [block("/*", "*/")],
  docComments: [...DOC_BLOCK_STAR],
  strings: [dq({ interpolation: "${}" }), sq()],
  declarationKeywords: [
    "public",
    "private",
    "protected",
    "static",
    "abstract",
    "final",
    "class",
    "interface",
    "trait",
    "enum",
    "function",
    "const",
    "var",
  ],
  docConvention: "phpdoc",
  phpContext: true,
  heredocs: true,
};

const RUBY: LanguageProfile = {
  id: "ruby",
  symbolEndStrategy: "end-keyword",
  family: "ruby",
  extensions: ["rb", "rake", "gemspec", "ru"],
  basenames: ["Rakefile", "Gemfile", "Podfile"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  lineBlockComments: [{ open: "=begin", close: "=end" }],
  docComments: [],
  strings: [dq({ interpolation: "#{}" }), sq()],
  declarationKeywords: [
    "def",
    "class",
    "module",
    "public",
    "private",
    "protected",
    "attr_reader",
    "attr_writer",
    "attr_accessor",
  ],
  docConvention: "rdoc",
  attachedLineCommentsAreDoc: true,
  heredocs: true,
};

const LUA: LanguageProfile = {
  id: "lua",
  symbolEndStrategy: "end-keyword",
  family: "lua",
  extensions: ["lua"],
  lineCommentPrefixes: ["--"],
  blockComments: [],
  docComments: [{ form: "line-prefix", prefix: "---" }],
  strings: [dq(), sq()],
  declarationKeywords: ["function", "local"],
  docConvention: "ldoc",
  longBrackets: true,
};

const SHELL: LanguageProfile = {
  id: "shell",
  symbolEndStrategy: "braces",
  family: "shell",
  extensions: ["sh", "bash", "zsh"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [dq({ interpolation: "${}" }), sq({ raw: true })],
  declarationKeywords: ["function"],
  docConvention: "shell-comment",
  heredocs: true,
};

const SQL: LanguageProfile = {
  id: "sql",
  symbolEndStrategy: "line",
  family: "sql",
  extensions: ["sql"],
  lineCommentPrefixes: ["--"],
  blockComments: [block("/*", "*/")],
  docComments: [],
  strings: [sq({ escape: "double-single" }), dq({ escape: "double-double" })],
  declarationKeywords: ["create", "procedure", "function", "table", "view", "trigger"],
  docConvention: "sql-comment",
};

const YAML: LanguageProfile = {
  id: "yaml",
  symbolEndStrategy: "line",
  family: "yaml",
  extensions: ["yaml", "yml"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [dq(), sq({ escape: "double-single" })],
  declarationKeywords: [],
};

const TOML: LanguageProfile = {
  id: "toml",
  symbolEndStrategy: "line",
  family: "toml",
  extensions: ["toml"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "" },
    { quote: "'''", kind: "triple-single", multiline: true, raw: true, interpolation: "" },
    dq(),
    sq({ raw: true }),
  ],
  declarationKeywords: [],
};

const HTML: LanguageProfile = {
  id: "html",
  symbolEndStrategy: "line",
  family: "html",
  extensions: ["html", "htm", "xml", "xsl", "svg"],
  lineCommentPrefixes: [],
  blockComments: [block("<!--", "-->")],
  docComments: [],
  strings: [dq(), sq()],
  declarationKeywords: [],
};

const CSS: LanguageProfile = {
  id: "css",
  symbolEndStrategy: "braces",
  family: "css",
  extensions: ["css", "scss", "sass", "less"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [],
  strings: [dq(), sq()],
  declarationKeywords: [],
};

const DART: LanguageProfile = {
  id: "dart",
  symbolEndStrategy: "braces",
  family: "dart",
  extensions: ["dart"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/", true)],
  docComments: [
    { form: "line-prefix", prefix: "///" },
    { form: "block-leading", opener: "/**" },
  ],
  strings: [
    { quote: "'''", kind: "triple-single", multiline: true, raw: false, interpolation: "${}" },
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "${}" },
    dq({ interpolation: "${}" }),
    sq({ interpolation: "${}" }),
  ],
  declarationKeywords: [
    "class",
    "mixin",
    "extension",
    "enum",
    "typedef",
    "abstract",
    "final",
    "const",
    "var",
    "void",
    "get",
    "set",
  ],
  docConvention: "dartdoc",
};

const ELIXIR: LanguageProfile = {
  id: "elixir",
  symbolEndStrategy: "end-keyword",
  family: "elixir",
  extensions: ["ex", "exs"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "#{}" },
    dq({ interpolation: "#{}" }),
    sq(),
    { quote: "'''", kind: "triple-single", multiline: true, raw: false, interpolation: "#{}" },
  ],
  declarationKeywords: [
    "def",
    "defp",
    "defmacro",
    "defmacrop",
    "defmodule",
    "defprotocol",
    "defimpl",
    "defstruct",
    "defguard",
  ],
  docConvention: "exdoc",
  docstringMarkers: ["@doc", "@moduledoc", "@typedoc"],
};

const SCALA: LanguageProfile = {
  id: "scala",
  symbolEndStrategy: "braces",
  family: "scala",
  extensions: ["scala", "sc"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/", true)],
  docComments: [...DOC_BLOCK_STAR],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: true, interpolation: "" },
    dq(),
    sq(),
  ],
  declarationKeywords: [
    "public",
    "private",
    "protected",
    "abstract",
    "final",
    "sealed",
    "case",
    "class",
    "trait",
    "object",
    "enum",
    "def",
    "val",
    "var",
    "type",
  ],
  docConvention: "scaladoc",
  charLiterals: true,
};

const PERL: LanguageProfile = {
  id: "perl",
  symbolEndStrategy: "braces",
  family: "perl",
  extensions: ["pl", "pm", "t", "pod"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  lineBlockComments: [
    { open: "=begin", close: "=cut" },
    { open: "=pod", close: "=cut" },
    { open: "=head", close: "=cut" },
    { open: "=for", close: "=cut" },
  ],
  docComments: [],
  strings: [dq(), sq()],
  declarationKeywords: ["sub", "package", "my", "our", "local"],
  docConvention: "pod",
  heredocs: true,
};

const R: LanguageProfile = {
  id: "r",
  symbolEndStrategy: "line",
  family: "r",
  extensions: ["r"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [{ form: "line-prefix", prefix: "#'" }],
  strings: [dq(), sq()],
  declarationKeywords: ["function"],
  docConvention: "roxygen2",
};

const HASKELL: LanguageProfile = {
  id: "haskell",
  symbolEndStrategy: "line",
  family: "haskell",
  extensions: ["hs", "lhs"],
  lineCommentPrefixes: ["--"],
  blockComments: [block("{-", "-}", true)],
  docComments: [
    { form: "line-prefix", prefix: "-- |" },
    { form: "block-leading", opener: "{-|" },
  ],
  strings: [dq(), sq()],
  declarationKeywords: ["data", "type", "newtype", "class", "instance", "module"],
  docConvention: "haddock",
};

const OCAML: LanguageProfile = {
  id: "ocaml",
  symbolEndStrategy: "line",
  family: "ocaml",
  extensions: ["ml", "mli"],
  lineCommentPrefixes: [],
  blockComments: [block("(*", "*)", true)],
  docComments: [{ form: "block-leading", opener: "(**" }],
  strings: [dq()],
  declarationKeywords: ["let", "type", "module", "class", "val", "exception", "external"],
  docConvention: "ocamldoc",
};

const POWERSHELL: LanguageProfile = {
  id: "powershell",
  symbolEndStrategy: "braces",
  family: "powershell",
  extensions: ["ps1", "psm1", "psd1"],
  lineCommentPrefixes: ["#"],
  blockComments: [block("<#", "#>", true)],
  docComments: [],
  strings: [dq(), sq({ raw: true })],
  declarationKeywords: ["function", "param", "class", "enum"],
  docConvention: "comment-based-help",
};

const CLOJURE: LanguageProfile = {
  id: "clojure",
  symbolEndStrategy: "line",
  family: "clojure",
  extensions: ["clj", "cljs", "cljc", "edn"],
  lineCommentPrefixes: [";;", ";"],
  blockComments: [],
  docComments: [],
  strings: [dq()],
  declarationKeywords: [
    "defn",
    "def",
    "defn-",
    "defrecord",
    "deftype",
    "defprotocol",
    "defmacro",
    "ns",
  ],
  docConvention: "clojure-convention",
};

const ZIG: LanguageProfile = {
  id: "zig",
  symbolEndStrategy: "braces",
  family: "zig",
  extensions: ["zig"],
  lineCommentPrefixes: ["//"],
  blockComments: [],
  docComments: [
    { form: "line-prefix", prefix: "///" },
    { form: "line-prefix", prefix: "//!" },
  ],
  strings: [dq()],
  declarationKeywords: ["pub", "fn", "const", "var", "test", "comptime", "struct", "enum", "union"],
  docConvention: "zig-doc",
  innerDocLinePrefixes: ["//!"],
  charLiterals: true,
};

const JULIA: LanguageProfile = {
  id: "julia",
  symbolEndStrategy: "end-keyword",
  family: "julia",
  extensions: ["jl"],
  lineCommentPrefixes: ["#"],
  blockComments: [block("#=", "=#", true)],
  docComments: [],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "" },
    dq(),
    sq(),
  ],
  declarationKeywords: [
    "function",
    "struct",
    "abstract",
    "primitive",
    "mutable",
    "const",
    "macro",
    "module",
  ],
  docConvention: "julia-docstring",
  bareTripleDocstrings: true,
};

const OBJC: LanguageProfile = {
  id: "objc",
  symbolEndStrategy: "braces",
  family: "objc",
  extensions: ["m", "mm"],
  lineCommentPrefixes: ["//"],
  blockComments: [block("/*", "*/")],
  docComments: [...DOC_BLOCK_STAR, { form: "line-prefix", prefix: "///" }],
  strings: [
    { quote: '@"', kind: "double", multiline: false, raw: false, interpolation: "", close: '"' },
    dq(),
    sq(),
  ],
  declarationKeywords: [
    "@interface",
    "@implementation",
    "@protocol",
    "@property",
    "typedef",
    "struct",
    "enum",
  ],
  docConvention: "doxygen",
  charLiterals: true,
};

const HCL: LanguageProfile = {
  id: "hcl",
  symbolEndStrategy: "braces",
  family: "hcl",
  extensions: ["tf", "tfvars", "hcl"],
  lineCommentPrefixes: ["#", "//"],
  blockComments: [block("/*", "*/")],
  docComments: [],
  strings: [dq({ interpolation: "${}" })],
  declarationKeywords: [],
};

const NIX: LanguageProfile = {
  id: "nix",
  symbolEndStrategy: "braces",
  family: "nix",
  extensions: ["nix"],
  lineCommentPrefixes: ["#"],
  blockComments: [block("/*", "*/", true)],
  docComments: [],
  strings: [
    dq({ interpolation: "${}" }),
    {
      quote: "''",
      kind: "triple-single",
      multiline: true,
      raw: false,
      interpolation: "${}",
      escape: "none",
    },
  ],
  declarationKeywords: ["let", "rec"],
};

const INI: LanguageProfile = {
  id: "ini",
  symbolEndStrategy: "line",
  family: "ini",
  extensions: ["ini", "properties", "cfg"],
  lineCommentPrefixes: [";", "#"],
  blockComments: [],
  docComments: [],
  strings: [dq()],
  declarationKeywords: [],
};

const DOCKERFILE: LanguageProfile = {
  id: "dockerfile",
  symbolEndStrategy: "line",
  family: "dockerfile",
  extensions: ["dockerfile"],
  basenames: ["Dockerfile", "Containerfile"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [dq(), sq()],
  declarationKeywords: [],
};

const MAKEFILE: LanguageProfile = {
  id: "makefile",
  symbolEndStrategy: "line",
  family: "makefile",
  extensions: ["mk"],
  basenames: ["Makefile", "makefile", "GNUmakefile"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [dq(), sq()],
  declarationKeywords: [],
};

export const LANGUAGE_PROFILES: readonly LanguageProfile[] = [
  TYPESCRIPT,
  JAVASCRIPT,
  PYTHON,
  GO,
  RUST,
  JAVA,
  KOTLIN,
  CSHARP,
  C,
  CPP,
  SWIFT,
  PHP,
  RUBY,
  LUA,
  SHELL,
  SQL,
  YAML,
  TOML,
  HTML,
  CSS,
  DART,
  ELIXIR,
  SCALA,
  PERL,
  R,
  HASKELL,
  OCAML,
  POWERSHELL,
  CLOJURE,
  ZIG,
  JULIA,
  OBJC,
  HCL,
  NIX,
  INI,
  DOCKERFILE,
  MAKEFILE,
];

const BY_BASENAME = new Map<string, LanguageProfile>();
for (const profile of LANGUAGE_PROFILES) {
  for (const base of profile.basenames ?? []) BY_BASENAME.set(base.toLowerCase(), profile);
}

/** Look up a profile by file extension (with or without the leading dot, any case). */
export function profileForExtension(extension: string): LanguageProfile | null {
  const ext = extension.replace(/^\./, "").toLowerCase();
  if (ext === "") return null;
  return LANGUAGE_PROFILES.find((profile) => profile.extensions.includes(ext)) ?? null;
}

/**
 * Look up the profile for a path: exact basename first (Dockerfile/Makefile/...),
 * then the final extension. `null` means the caller skips the file.
 */
export function profileForPath(path: string): LanguageProfile | null {
  const base = path.split(/[\\/]/).pop() ?? path;
  const byBasename = BY_BASENAME.get(base.toLowerCase());
  if (byBasename !== undefined) return byBasename;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return profileForExtension(base.slice(dot + 1));
}

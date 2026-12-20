/**
 * Language profiles for the lexical scanner (proposal section 4.2): the only place that
 * knows a language's comment and string syntax. The lexer is driven purely by these
 * profiles, so a new language family is data, not new scanning code. An unknown
 * extension yields `null` and the caller skips the file.
 */

import type { StringQuoteKind } from "./types.ts";

export type LanguageFamily =
  | "typescript"
  | "python"
  | "go"
  | "rust"
  | "c-like"
  | "shell"
  | "markdown";

export interface BlockCommentDef {
  open: string;
  close: string;
  nestable: boolean;
}

export type DocCommentDef =
  | { form: "block-leading"; opener: string }
  | { form: "line-prefix"; prefix: string };

export interface StringDef {
  quote: string;
  kind: StringQuoteKind;
  multiline: boolean;
  raw: boolean;
  /** Interpolation marker shape: `"${}"`, `"{}"` (f-strings), or `""` for none. */
  interpolation: string;
}

export interface LanguageProfile {
  id: string;
  family: LanguageFamily;
  extensions: readonly string[];
  lineCommentPrefixes: readonly string[];
  blockComments: readonly BlockCommentDef[];
  docComments: readonly DocCommentDef[];
  strings: readonly StringDef[];
  /** True when regex literals need the division heuristic (JavaScript family). */
  regexLiteral?: boolean;
  /** True when a plain leading line-comment group is the doc convention (Go). */
  attachedLineCommentsAreDoc?: boolean;
  markup?: "markdown";
}

const TS_JS: LanguageProfile = {
  id: "typescript-js",
  family: "typescript",
  extensions: ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"],
  lineCommentPrefixes: ["//"],
  blockComments: [{ open: "/*", close: "*/", nestable: false }],
  docComments: [
    { form: "block-leading", opener: "/**" },
    { form: "line-prefix", prefix: "///" },
  ],
  strings: [
    { quote: '"', kind: "double", multiline: false, raw: false, interpolation: "" },
    { quote: "'", kind: "single", multiline: false, raw: false, interpolation: "" },
    { quote: "`", kind: "template", multiline: true, raw: false, interpolation: "${}" },
  ],
  regexLiteral: true,
};

const PYTHON: LanguageProfile = {
  id: "python",
  family: "python",
  extensions: ["py", "pyi"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "{}" },
    { quote: "'''", kind: "triple-single", multiline: true, raw: false, interpolation: "{}" },
    { quote: '"', kind: "double", multiline: false, raw: false, interpolation: "{}" },
    { quote: "'", kind: "single", multiline: false, raw: false, interpolation: "{}" },
  ],
};

const GO: LanguageProfile = {
  id: "go",
  family: "go",
  extensions: ["go"],
  lineCommentPrefixes: ["//"],
  blockComments: [{ open: "/*", close: "*/", nestable: false }],
  docComments: [],
  strings: [
    { quote: '"', kind: "double", multiline: false, raw: false, interpolation: "" },
    { quote: "`", kind: "backtick", multiline: true, raw: true, interpolation: "" },
  ],
  attachedLineCommentsAreDoc: true,
};

const RUST: LanguageProfile = {
  id: "rust",
  family: "rust",
  extensions: ["rs"],
  lineCommentPrefixes: ["//"],
  blockComments: [{ open: "/*", close: "*/", nestable: true }],
  docComments: [
    { form: "line-prefix", prefix: "///" },
    { form: "line-prefix", prefix: "//!" },
    { form: "block-leading", opener: "/**" },
  ],
  strings: [{ quote: '"', kind: "double", multiline: false, raw: false, interpolation: "" }],
};

const C_LIKE: LanguageProfile = {
  id: "c-like",
  family: "c-like",
  extensions: ["java", "c", "h", "cpp", "cc", "cxx", "hpp", "cs", "kt", "kts", "swift", "scala"],
  lineCommentPrefixes: ["//"],
  blockComments: [{ open: "/*", close: "*/", nestable: false }],
  docComments: [
    { form: "block-leading", opener: "/**" },
    { form: "line-prefix", prefix: "///" },
  ],
  strings: [
    { quote: '"""', kind: "triple-double", multiline: true, raw: false, interpolation: "" },
    { quote: '"', kind: "double", multiline: false, raw: false, interpolation: "" },
    { quote: "'", kind: "single", multiline: false, raw: false, interpolation: "" },
  ],
};

const SHELL: LanguageProfile = {
  id: "shell",
  family: "shell",
  extensions: ["sh", "bash", "zsh"],
  lineCommentPrefixes: ["#"],
  blockComments: [],
  docComments: [],
  strings: [
    { quote: '"', kind: "double", multiline: false, raw: false, interpolation: "${}" },
    { quote: "'", kind: "single", multiline: false, raw: true, interpolation: "" },
  ],
};

const MARKDOWN: LanguageProfile = {
  id: "markdown",
  family: "markdown",
  extensions: ["md", "markdown", "mdx"],
  lineCommentPrefixes: [],
  blockComments: [{ open: "<!--", close: "-->", nestable: false }],
  docComments: [],
  strings: [],
  markup: "markdown",
};

export const LANGUAGE_PROFILES: readonly LanguageProfile[] = [
  TS_JS,
  PYTHON,
  GO,
  RUST,
  C_LIKE,
  SHELL,
  MARKDOWN,
];

/** Look up a profile by file extension (with or without the leading dot, any case). */
export function profileForExtension(extension: string): LanguageProfile | null {
  const ext = extension.replace(/^\./, "").toLowerCase();
  if (ext === "") return null;
  return LANGUAGE_PROFILES.find((profile) => profile.extensions.includes(ext)) ?? null;
}

/** Look up the profile for a path by its extension; `null` means the caller skips the file. */
export function profileForPath(path: string): LanguageProfile | null {
  const base = path.split(/[\\/]/).pop() ?? path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return profileForExtension(base.slice(dot + 1));
}

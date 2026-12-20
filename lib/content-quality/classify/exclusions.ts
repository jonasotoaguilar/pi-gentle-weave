/**
 * Path exclusions and directive-comment recognition (proposal section 3.2): a pure
 * glob matcher (double-star, star, question-mark) plus the helpers the classifier
 * applies before any surface assignment. Patterns without a `/` also match the
 * basename at any depth, and a leading double-star slash also matches at the root —
 * the usual glob conventions the
 * catalog's built-in exclusion list relies on.
 */

function globToRegExp(glob: string): RegExp {
  let source = "^";
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 3;
    } else if (glob.startsWith("/**", i) && i + 3 === glob.length) {
      source += "(?:/.*)?";
      i += 3;
    } else if (glob.startsWith("**", i)) {
      source += ".*";
      i += 2;
    } else if (glob[i] === "*") {
      source += "[^/]*";
      i++;
    } else if (glob[i] === "?") {
      source += "[^/]";
      i++;
    } else {
      const ch = glob[i] ?? "";
      const specials = [".", "+", "^", "$", "{", "}", "(", ")", "|", "[", "\\"];
      source += specials.includes(ch) ? "\\" + ch : ch;
      i++;
    }
  }
  source += "$";
  return new RegExp(source);
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Whether `path` matches a single glob (`**` crosses separators, `*`/`?` do not). */
export function matchesGlob(path: string, glob: string): boolean {
  const normalized = normalizePath(path);
  const pattern = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const regex = globToRegExp(pattern);
  if (regex.test(normalized)) return true;
  if (!pattern.includes("/")) {
    const base = normalized.split("/").pop() ?? normalized;
    return regex.test(base);
  }
  return false;
}

/** Whether any exclusion glob matches `path`. */
export function isExcludedPath(path: string, exclusions: readonly string[]): boolean {
  return exclusions.some((glob) => matchesGlob(path, glob));
}

/**
 * Whether a comment text starts with a machine-directive prefix (lint suppressions,
 * type ignores, shebangs, build tags). Comparison is case-insensitive on the prefix.
 */
export function isDirectiveComment(text: string, directivePrefixes: readonly string[]): boolean {
  const trimmed = text.trimStart().toLowerCase();
  return directivePrefixes.some((prefix) => trimmed.startsWith(prefix.toLowerCase()));
}

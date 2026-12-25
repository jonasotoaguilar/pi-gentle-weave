/**
 * Shared text measurement and clipping over the host's injected TUI helpers.
 *
 * Widths are terminal cells: when the host provides `visibleWidth`/`truncateToWidth` they
 * decide, otherwise the fallback is a plain codepoint count/slice after stripping ANSI
 * colour escapes, so a paint and a clip can never disagree.
 */

export interface TextHelpers {
  visibleWidth?: (text: string) => number;
  truncateToWidth?: (text: string, width: number, ellipsis?: string) => string;
}

/** Measure `text` in terminal cells through the injected helpers, when available. */
export function measureText(helpers: TextHelpers | null | undefined, text: unknown): number {
  try {
    if (helpers && typeof helpers.visibleWidth === "function") {
      const size = Number(helpers.visibleWidth(String(text)));
      if (Number.isFinite(size)) return size;
    }
  } catch {
    // Fall through to the plain codepoint count.
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour escapes before measuring
  return [...String(text).replace(/\x1b\[[0-9;]*m/g, "")].length;
}

/**
 * Truncate `text` to `width` cells. With an ellipsis and a codepoint fallback, the cut keeps
 * `width - 1` characters plus the ellipsis; an omitted ellipsis falls back to a bare slice.
 */
export function truncateText(
  helpers: TextHelpers | null | undefined,
  text: unknown,
  width: number,
  ellipsis?: string,
): string {
  try {
    if (helpers && typeof helpers.truncateToWidth === "function") {
      const cut = helpers.truncateToWidth(String(text), width, ellipsis);
      if (typeof cut === "string") return cut;
    }
  } catch {
    // Fall through to the plain codepoint slice.
  }
  const chars = [...String(text)];
  return chars.length > width
    ? `${chars.slice(0, Math.max(0, width - 1)).join("")}${ellipsis === undefined ? "" : ellipsis}`
    : String(text);
}

/** Clip `text` to `room` cells: unchanged when it fits, ellipsis-truncated otherwise. */
export function clipText(
  helpers: TextHelpers | null | undefined,
  text: string,
  room: number,
): string {
  if (room <= 0) return "";
  if (measureText(helpers, text) <= room) return text;
  return truncateText(helpers, text, room, "…");
}

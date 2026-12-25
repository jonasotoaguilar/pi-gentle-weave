import { describe, expect, it } from "vitest";
import { stripAnsi } from "../../lib/odd-panel/odd-markdown.ts";
import { createOddView } from "../../lib/odd-panel/odd-view.ts";
import { helpers, theme } from "./helpers.ts";

function frame(view: ReturnType<typeof createOddView>) {
  return view.render(100).map(stripAnsi).join("\n");
}

describe("odd view document cache", () => {
  it("evicts least recently used documents beyond the cap and keeps the displayed one", () => {
    const docs = Array.from({ length: 16 }, (_, i) => ({
      name: `doc-${i}`,
      path: `/repo/odd/tasks/doc-${i}.md`,
    }));
    const loads = new Map<string, number>();
    const view = createOddView({
      docs,
      helpers,
      theme,
      rowsAvailable: () => 24,
      requestRender: () => {},
      loadDoc: (_doc: unknown, key: string) => {
        loads.set(key, (loads.get(key) ?? 0) + 1);
        return { ok: true, text: "# odd\n" };
      },
    });
    // Visit far more documents than the small retained cap.
    for (const doc of docs) view.focusDocument(doc.path);
    const firstPath = docs[0]?.path ?? "";
    const lastPath = docs[docs.length - 1]?.path ?? "";
    const secondLastPath = docs[docs.length - 2]?.path ?? "";
    // The currently displayed document is never re-read.
    view.render(100);
    view.focusDocument(lastPath);
    expect(loads.get(lastPath)).toBe(1);
    // An early document fell out of the LRU and is read again on return.
    view.focusDocument(firstPath);
    expect(loads.get(firstPath)).toBe(2);
    // The most recently visited survivors are still retained.
    view.focusDocument(secondLastPath);
    expect(loads.get(secondLastPath)).toBe(1);
  });

  it("memoizes the filtered/sorted rows per query, order and listing identity", () => {
    const alpha = { name: "alpha", path: "/repo/odd/tasks/alpha.md" };
    const beta = { name: "beta", path: "/repo/odd/tasks/beta.md" };
    const gamma = { name: "gamma", path: "/repo/odd/tasks/gamma.md" };
    const docs = [gamma, alpha, beta];
    const view = createOddView({
      docs,
      helpers,
      theme,
      rowsAvailable: () => 24,
      requestRender: () => {},
      loadDoc: () => ({ ok: true, text: "# odd\n" }),
    });
    view.handleInput("s"); // name order: alpha, beta, gamma
    let text = frame(view);
    expect(text.indexOf("alpha")).toBeLessThan(text.indexOf("beta"));
    // In-place mutation does not disturb the memoized sequence...
    alpha.name = "omega";
    text = frame(view);
    expect(text.indexOf("omega")).toBeLessThan(text.indexOf("beta"));
    // ...until the listing identity changes.
    view.applyDocs([gamma, alpha, beta]);
    text = frame(view);
    expect(text.indexOf("omega")).toBeGreaterThan(text.indexOf("gamma"));
  });

  it("memoizes the filtered rows for the live query until the query changes", () => {
    const alpha = { name: "alpha", path: "/repo/odd/tasks/alpha.md" };
    const beta = { name: "beta", path: "/repo/odd/tasks/beta.md" };
    const view = createOddView({
      docs: [alpha, beta],
      helpers,
      theme,
      rowsAvailable: () => 24,
      requestRender: () => {},
      loadDoc: () => ({ ok: true, text: "# odd\n" }),
    });
    view.handleInput("t");
    for (const character of "alp") view.handleInput(character);
    expect(frame(view)).toContain("alpha");
    beta.name = "alpaca";
    // Same query + listing: the cached filtered list still holds only alpha.
    expect(frame(view)).not.toContain("alpaca");
    // Editing the query recomputes the filter.
    view.handleInput("\x7f");
    expect(frame(view)).toContain("alpaca");
  });
});

import { describe, expect, it } from "vitest";
import { createFilesPickerView, FOOTER_ENTRIES } from "../../lib/files/files-picker-view.ts";
import { helpers, stripAnsi, theme, waitFor } from "../files/helpers.ts";

function picker() {
  return createFilesPickerView({
    theme,
    helpers,
    rowsAvailable: () => 40,
    scope: { root: "/tmp/repo", label: "main" },
    loadEntries: async () => ({ ok: true, entries: [{ path: "README.md", state: "clean" }] }),
    loadPreview: async () => ({ kind: "text", lines: ["# fixture"] }),
  });
}

function legendLine(component: { render(width: number): string[] }, width = 200): string {
  const lines = component.render(width).map((line) => stripAnsi(line));
  const line = lines.find((candidate) => candidate.includes("altern"));
  if (line === undefined) throw new Error(`no altern legend in:\n${lines.join("\n")}`);
  return line;
}

// The framed footer row starts `│ `; the first painted token follows it (S2),
// and that token is exactly `⇄ altern` with no select/deselect suffix (S1).
function expectAlternFirst(line: string): void {
  const content = line.replace(/^│\s*/, "").trimStart();
  expect(content.startsWith("⇄ altern")).toBe(true);
  expect(content).not.toMatch(/altern (focus|back|candidates|sessions|select|deselect)\b/);
  const next = content.indexOf("move");
  const moveAt = next >= 0 ? next : content.indexOf("\u2191");
  if (moveAt >= 0) expect(content.indexOf("altern")).toBeLessThan(moveAt);
}

describe("files panel legend: plain altern, always first (S1, S2)", () => {
  it("list legend: altern is the first token and carries no suffix", async () => {
    const view = picker();
    await waitFor(() => view.render(200).join("\n").includes("README.md"), "the listing");
    expectAlternFirst(legendLine(view));
  });

  it("preview legend: altern stays first after entering the preview focus", async () => {
    const view = picker();
    await waitFor(() => view.render(200).join("\n").includes("README.md"), "the listing");
    await waitFor(() => view.render(200).join("\n").includes("fixture"), "the preview");
    view.handleInput("\u001b[C");
    const line = legendLine(view);
    expectAlternFirst(line);
    expect(line).not.toMatch(/altern (select|deselect)\b/);
  });

  it("narrow width: compaction keeps altern first and plain", async () => {
    const view = picker();
    await waitFor(() => view.render(200).join("\n").includes("README.md"), "the listing");
    expectAlternFirst(legendLine(view, 48));
  });

  it("the exported list footer entries spell altern plainly and lead with it", () => {
    expect(FOOTER_ENTRIES[0]?.text).toBe("⇄ altern");
    for (const entry of FOOTER_ENTRIES) {
      expect(entry.text).not.toMatch(/altern \S/);
      expect(entry.short).not.toMatch(/altern \S/);
    }
  });
});

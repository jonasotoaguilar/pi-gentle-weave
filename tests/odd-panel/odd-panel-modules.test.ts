import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FILE_CARD_IDENTITY,
  fileCardIdentity,
  fileCardLineRange,
  isMarkdownFile,
  ODD_FILE_CARD,
  SKILL_FILE_CARD,
} from "../../lib/cards/skill-odd-card.ts";
import { autoIdentityName, humanizeOddName } from "../../lib/odd-panel/odd-auto-identity.ts";
import {
  listOddDocsAsync,
  listOddDocsLocal,
  readOddDocAsync,
} from "../../lib/odd-panel/odd-docs.ts";
import { groupOddDocs } from "../../lib/odd-panel/odd-group.ts";
import { buildListing, compareEntries } from "../../lib/odd-panel/odd-listing.ts";
import { renderOddMarkdown, stripAnsi } from "../../lib/odd-panel/odd-markdown.ts";
import { railRows } from "../../lib/odd-panel/odd-rail-model.ts";
import { createOddRailSection } from "../../lib/odd-panel/odd-rail-section.ts";
import {
  associatedFromHistory,
  createOddSession,
  TOUCH_ENTRY_TYPE,
} from "../../lib/odd-panel/odd-session.ts";
import { createOddView, RELOAD_SUPERSEDED } from "../../lib/odd-panel/odd-view.ts";
import { appendOddWorktreesSection, SECTION } from "../../lib/odd-panel/odd-worktrees-prompt.ts";
import { createHarness, writeFileAt } from "../core/git/helpers.ts";
import { helpers, theme } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("odd markdown rendering", () => {
  it("renders headings, bullets, tables and strips control sequences", () => {
    const lines = renderOddMarkdown(
      "# Title\n\n## Specs\n\n- S1: rule\n\n| ID | Status |\n|---|---|\n| T1 | done |\n\n\u001b[31mred\u001b[0m",
      { width: 60 },
    );
    const body = lines.map(stripAnsi).join("\n");
    expect(body).toContain("▌ Title");
    expect(body).toContain("▌ Specs");
    expect(body).toContain("• S1: rule");
    expect(body).toContain("ID | Status");
    expect(body).toContain("T1 | done");
    expect(body).not.toContain("\u001b");
  });

  it("marks done and pending task rows with distinct roles and TUI-only glyphs", () => {
    const roles: Array<[string, string]> = [];
    const lines = renderOddMarkdown(
      "# Title\n\n## Tasks\n\n| ID | Specs | Work | Route | Status |\n|---|---|---|---|---|\n| T1 | S1 | a | inline | done — commit |\n| T2 | S1 | b | inline | todo |\n",
      {
        width: 80,
        paint: (role: string, text: string) => {
          roles.push([role, text]);
          return text;
        },
      },
    );
    const body = lines.map(stripAnsi).join("\n");
    expect(body).toContain("✓ T1");
    expect(body).toContain("○ T2");
    expect(roles.some(([role, text]) => role === "success" && text.includes("T1"))).toBe(true);
    expect(roles.some(([role, text]) => role === "warning" && text.includes("T2"))).toBe(true);
  });

  it("marks commit-hash tasks done in a Commit-column table and current bullet tasks", () => {
    const table = renderOddMarkdown(
      "# Title\n\n## Tasks\n\n| ID | Task | Specs | Route | Commit |\n|---|---|---|---|---|\n| T1 | a | S1 | inline | `9ec89e2` |\n| T2 | b | S1 | inline | 1 |\n",
      { width: 100 },
    )
      .map(stripAnsi)
      .join("\n");
    expect(table).toContain("✓ T1");
    expect(table).toContain("○ T2");

    const bullets = renderOddMarkdown(
      "# Title\n\n## Tasks\n\n- T1 [x] S1 — work. Route: inline. Commit: `250cec03`\n- T2 [x] S1 — only checked\n",
      { width: 100 },
    )
      .map(stripAnsi)
      .join("\n");
    expect(bullets).toContain("✓ T1");
    expect(bullets).toContain("○ T2");
  });
});

describe("odd listing origin", () => {
  it("carries a document origin through the listing for the row meta cell", () => {
    const result = buildListing({
      groups: [
        {
          checkoutName: "main",
          checkoutRoot: "/repo",
          isMain: true,
          docs: [
            {
              name: "merged-odd",
              docPath: "/repo/odd/tasks/merged-odd.md",
              mtimeMs: 10,
              origin: "the-worktree",
            },
          ],
        },
      ],
    });
    expect(
      (result as unknown as { groups: Array<{ entries: Array<{ origin?: string }> }> }).groups[0]
        ?.entries[0]?.origin,
    ).toBe("the-worktree");
  });
});

describe("odd docs discovery", () => {
  it("scans local documents and reads one asynchronously", async () => {
    const fixture = await harness.repo();
    await writeFileAt(fixture.repo, "odd/tasks/beta.md", "# Beta\n");
    await writeFileAt(fixture.repo, "odd/tasks/alpha.md", "# Alpha\n");
    const local = listOddDocsLocal(fixture.repo);
    expect(local.ok).toBe(true);
    expect(local.docs.map((doc: { name: string }) => doc.name).sort()).toEqual(["alpha", "beta"]);
    const asyncListing = await listOddDocsAsync(fixture.repo, undefined);
    expect(asyncListing.ok).toBe(true);
    expect(asyncListing.docs).toHaveLength(2);
    const read = await readOddDocAsync(asyncListing.docs[0]);
    expect(read.ok).toBe(true);
    expect(read.text).toContain("#");
    const missing = await readOddDocAsync({ path: join(fixture.root, "missing.md") });
    expect(missing.ok).toBe(false);
  });
});

describe("odd listing labels and order", () => {
  it("keeps unique names plain and disambiguates collisions by checkout", () => {
    const mainRoot = "/tmp/odd-listing/main";
    const wtRoot = "/tmp/odd-listing/wt";
    const doc = (root: string, name: string, mtimeMs: number) => ({
      name,
      docPath: join(root, "odd", "tasks", `${name}.md`),
      mtimeMs,
    });
    const result = buildListing({
      groups: [
        {
          checkoutName: "main",
          checkoutRoot: mainRoot,
          isMain: true,
          docs: [doc(mainRoot, "shared", 10), doc(mainRoot, "only-main", 30)],
        },
        {
          checkoutName: "wt",
          checkoutRoot: wtRoot,
          isMain: false,
          docs: [doc(wtRoot, "shared", 20), doc(wtRoot, "only-wt", 5)],
        },
      ],
    });
    const entries = (
      result as unknown as {
        groups: Array<{ entries: Array<{ label: string; checkout: string; name: string }> }>;
      }
    ).groups.flatMap((group) => group.entries);
    expect(entries.map((entry) => entry.label).sort()).toEqual([
      "only-main",
      "only-wt",
      "shared (main)",
      "shared (wt)",
    ]);
    expect(entries.find((entry) => entry.label === "shared (main)")?.checkout).toBe("main");
    expect(entries.find((entry) => entry.label === "shared (wt)")?.checkout).toBe("wt");
    expect(compareEntries({ mtimeMs: 2, name: "a" }, { mtimeMs: 1, name: "b" })).toBeLessThan(0);
  });
});

describe("odd session record", () => {
  it("registers write/edit touches on odd/tasks docs and rebuilds associations", () => {
    let now = 1000;
    const session = createOddSession({ now: () => now });
    expect(session.note({ toolName: "read", paths: ["odd/tasks/a.md"], cwd: "/repo" })).toBe(false);
    expect(session.note({ toolName: "write", paths: ["odd/tasks/a.md"], cwd: "/repo" })).toBe(true);
    now = 2000;
    expect(session.note({ toolName: "edit", paths: ["/repo/odd/tasks/b.md"], cwd: "/repo" })).toBe(
      true,
    );
    expect(session.touched().map((row: { name: string }) => row.name)).toEqual(["b", "a"]);
    const entry = session.entryOf(session.touched()[0]);
    expect(entry.customType).toBe(TOUCH_ENTRY_TYPE);
    const restored = createOddSession();
    expect(
      restored.restore([{ type: "custom", customType: TOUCH_ENTRY_TYPE, data: entry.data }]),
    ).toBe(1);
    expect(restored.has("/repo/odd/tasks/b.md")).toBe(true);
    const associated = associatedFromHistory([
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "1", name: "write", arguments: { path: "odd/tasks/c.md" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "1", isError: false } },
    ]);
    expect([...associated]).toEqual(["c"]);
  });
});

describe("odd auto identity and prompt", () => {
  it("humanizes ODD names and only seeds unnamed sessions", () => {
    expect(humanizeOddName("file-card-heading")).toBe("File card heading");
    expect(autoIdentityName("", "file-card")).toBe("File card");
    expect(autoIdentityName("Existing", "file-card")).toBeNull();
  });

  it("appends the ODD worktrees section once, appending only", () => {
    expect(SECTION).toContain("## ODD worktrees");
    const event = { systemPromptOptions: { appendSystemPrompt: "base" } };
    appendOddWorktreesSection(event, { env: {} });
    expect(
      event.systemPromptOptions.appendSystemPrompt.startsWith("base\n\n## ODD worktrees"),
    ).toBe(true);
    const once = event.systemPromptOptions.appendSystemPrompt;
    appendOddWorktreesSection(event, { env: {} });
    expect(event.systemPromptOptions.appendSystemPrompt).toBe(once);
    const child = { systemPromptOptions: { appendSystemPrompt: "" } };
    appendOddWorktreesSection(child, { env: { GENTLE_PI_AGENTS_CHILD: "1" } });
    expect(child.systemPromptOptions.appendSystemPrompt).toBe("");
  });
});

describe("odd rail model and section", () => {
  it("elects one row per associated name, newest copy wins", () => {
    const rows = railRows({
      associated: new Set(["alpha", "beta"]),
      groups: [
        {
          checkoutName: "main",
          checkoutRoot: "/main",
          isMain: true,
          docs: [
            { name: "alpha", docPath: "/main/odd/tasks/alpha.md", mtimeMs: 10 },
            { name: "unrelated", docPath: "/main/odd/tasks/unrelated.md", mtimeMs: 50 },
          ],
        },
        {
          checkoutName: "wt",
          checkoutRoot: "/wt",
          isMain: false,
          docs: [
            { name: "alpha", docPath: "/wt/odd/tasks/alpha.md", mtimeMs: 20 },
            { name: "beta", docPath: "/wt/odd/tasks/beta.md", mtimeMs: 5 },
          ],
        },
      ],
    });
    expect(
      rows.map((row: { name: string; checkoutName: string }) => [row.name, row.checkoutName]),
    ).toEqual([
      ["alpha", "wt"],
      ["beta", "wt"],
    ]);
  });

  it("builds a rail section with title and meta", async () => {
    const section = createOddRailSection({
      load: () => [
        {
          name: "alpha",
          docPath: "/repo/odd/tasks/alpha.md",
          checkoutRoot: "/repo",
          checkoutName: "main",
        },
      ],
      now: () => 1000,
    });
    await section.refresh();
    expect(section.section.id).toBe("odd-rail");
    expect(section.section.title).toBe("ODD");
    expect(section.section.meta({})).toBe("1 odd");
    expect(section.section.lines({})[0]?.label).toBe("alpha");
    section.dispose();
  });
});

describe("odd view loading and reload", () => {
  it("shows loading then applies groups and selects a pending target", async () => {
    const view = createOddView({
      groups: [],
      docs: [],
      loading: true,
      initialDoc: "/repo/odd/tasks/beta.md",
      helpers,
      theme,
      rowsAvailable: () => 20,
      requestRender: () => {},
      loadDoc: (doc: unknown) => ({
        ok: true,
        text: `# ${String((doc as { path?: string })?.path ?? "")}\n`,
      }),
    });
    expect(view.render(80).join("\n")).toContain("loading…");
    view.applyGroups([
      {
        checkoutName: "main",
        checkoutRoot: "/repo",
        isMain: true,
        docs: [
          { name: "alpha", docPath: "/repo/odd/tasks/alpha.md", mtimeMs: 10 },
          { name: "beta", docPath: "/repo/odd/tasks/beta.md", mtimeMs: 20 },
        ],
      },
    ]);
    const frame = view.render(80).map(stripAnsi).join("\n");
    expect(frame).not.toContain("loading…");
    expect(frame).toContain("beta");
    expect(view.state.index).toBe(0);
  });

  it("matches search terms separated by spaces as AND terms", () => {
    const docs = [
      { name: "focus-panel", path: "/repo/odd/tasks/focus-panel.md" },
      { name: "focus-design-panel", path: "/repo/odd/tasks/focus-design-panel.md" },
      { name: "unrelated", path: "/repo/odd/tasks/unrelated.md" },
    ];
    const view = createOddView({
      docs,
      helpers,
      theme,
      rowsAvailable: () => 20,
      requestRender: () => {},
      loadDoc: () => ({ ok: true, text: "# odd" }),
    });
    view.handleInput("t");
    for (const character of "focus panel") view.handleInput(character);
    const frame = view.render(100).map(stripAnsi).join("\n");
    expect(frame).toContain("focus panel");
    expect(frame).toContain("focus-panel");
    expect(frame).toContain("focus-design-panel");
    expect(frame).not.toContain("unrelated");
  });
});

describe("odd grouping and skill card", () => {
  it("groups main documents and a worktree delta", async () => {
    const fixture = await harness.repo();
    const { git, commitAll } = await import("../core/git/helpers.ts");
    await git(fixture.repo, ["checkout", "-q", "-B", "main"]);
    await writeFileAt(fixture.repo, "odd/tasks/main.md", "# Main\n");
    await commitAll(fixture.repo, "init");
    const wt = join(fixture.root, "wt");
    await git(fixture.repo, ["worktree", "add", "-q", "-b", "feat", wt, "main"]);
    await writeFileAt(wt, "odd/tasks/work.md", "# Work\n");
    const groups = await groupOddDocs({ repoRoot: fixture.repo, all: true, failClosed: true });
    expect(Array.isArray(groups)).toBe(true);
    if (!Array.isArray(groups)) return;
    expect(groups[0].isMain).toBe(true);
    expect(groups[0].docs.map((doc: { name: string }) => doc.name)).toEqual(["main"]);
    const worktreeGroup = groups.find((group: { isMain: boolean }) => !group.isMain);
    expect(worktreeGroup.docs.map((doc: { name: string }) => doc.name)).toEqual(["work"]);
  });

  it("classifies odd and skill file cards", () => {
    expect(fileCardIdentity("odd/tasks/foo.md")).toBe(ODD_FILE_CARD);
    expect(fileCardIdentity("skills/x/SKILL.md")).toBe(SKILL_FILE_CARD);
    expect(FILE_CARD_IDENTITY.ODD).toBe("odd");
    expect(isMarkdownFile("odd/tasks/foo.md")).toBe(true);
    expect(fileCardLineRange("read", { offset: 2, limit: 3 })).toBe(":2-4");
  });
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checklistItemTexts,
  extractChecklistSections,
  findPullRequestTemplate,
  GENERIC_CHECKLIST_ITEMS,
  markedChecksFromBody,
  markTypeCheckbox,
  renderChainDiagram,
  renderChecklistSections,
  renderGenericChecklist,
  renderLayerBody,
  renderTrackerBody,
  stripYamlFrontMatter,
} from "../../../lib/chained-pr/body.ts";
import { planLayers } from "../../../lib/chained-pr/layers.ts";

const SHAS = ["aaa1111aaaa1111", "bbb2222bbbb2222", "ccc3333cccc3333"];

const BODIES = [
  "What and why:\nWhy the core exists (why-core).\n\nHow it was tested:\nTested the core (tested-core).",
  "What and why:\nWhy the cli broke (why-cli).\n\nHow it was tested:\nTested the cli (tested-cli).",
  "What and why:\nWhy docs were missing (why-docs).\n\nHow it was tested:\nTested the docs (tested-docs).",
];

function makeLayers(withBodies = true) {
  const base = planLayers(
    [
      {
        sha: SHAS[0] as string,
        subject: "feat(core): add the core",
        body: withBodies ? (BODIES[0] as string) : "",
      },
      {
        sha: SHAS[1] as string,
        subject: "fix(cli): repair the cli",
        body: withBodies ? (BODIES[1] as string) : "",
      },
      {
        sha: SHAS[2] as string,
        subject: "docs: document the thing",
        body: withBodies ? (BODIES[2] as string) : "",
      },
    ],
    "feature/big",
  );
  return base.map((layer, i) => ({
    ...layer,
    prNumber: [11, 12, 13][i] as number,
    files: [
      {
        path: `src/file-${i}.ts`,
        status: "modified",
        additions: 10 * (i + 1),
        deletions: i + 1,
      },
    ],
  }));
}

const REPO_TEMPLATE = [
  "# Pull request",
  "",
  "## Summary",
  "",
  "Prose that is not a checklist section.",
  "",
  "## Checklist",
  "",
  "- [ ] `cargo fmt` and tests pass",
  "- [ ] One change per PR",
  "",
  "## Security",
  "",
  "Mark what this PR does.",
  "",
  "- [ ] Adds or bumps dependencies: which and why:",
  "- [ ] Starts processes or opens network connections",
  "- [ ] None of the above",
  "",
  "## Linked Issue",
  "",
  "- [ ] Not extracted even though it has a task item",
  "",
  "## What and why",
  "",
  "- [ ] Also not extracted",
  "",
].join("\n");

const REALISTIC_TEMPLATE = [
  "## Type",
  "",
  "- [ ] `feat` — new behavior",
  "- [ ] `fix` — bug fix",
  "- [ ] `docs` — documentation only",
  "- [ ] `refactor` / `test` / `chore` — no behavior change",
  "- [ ] Breaking change (public command, config, hook contract or on-disk format)",
  "",
  "## Test plan",
  "",
  "- [ ] Tests cover each rule this PR changes (RED observed before the fix)",
  "- [ ] Lint, type check and tests pass locally",
  "- [ ] Docs and help text updated where behavior changed",
  "",
].join("\n");

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "chained-pr-body-"));
  tempRoots.push(root);
  return root;
}

describe("findPullRequestTemplate", () => {
  it("finds .github/PULL_REQUEST_TEMPLATE.md first and strips YAML front matter", async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, ".github"), { recursive: true });
    await writeFile(
      join(repo, ".github", "PULL_REQUEST_TEMPLATE.md"),
      "---\nname: PR\nabout: hi\n---\n# Real template\nBody\n",
    );
    await writeFile(join(repo, "PULL_REQUEST_TEMPLATE.md"), "# Root should lose\n");
    const found = findPullRequestTemplate(repo);
    expect(found?.path).toContain(join(".github", "PULL_REQUEST_TEMPLATE.md"));
    expect(found?.content).toContain("# Real template");
    expect(found?.content).not.toContain("name: PR");
  });

  it("checks the remaining candidate locations in order", async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, "PULL_REQUEST_TEMPLATE.md"), "# Root\n");
    expect(findPullRequestTemplate(repo)?.content).toContain("# Root");

    const repo2 = await tempRepo();
    await mkdir(join(repo2, "docs"), { recursive: true });
    await writeFile(join(repo2, "docs", "PULL_REQUEST_TEMPLATE.md"), "# Docs\n");
    expect(findPullRequestTemplate(repo2)?.content).toContain("# Docs");

    const repo3 = await tempRepo();
    await mkdir(join(repo3, ".github"), { recursive: true });
    await writeFile(join(repo3, ".github", "pull_request_template.md"), "# Lower\n");
    expect(findPullRequestTemplate(repo3)?.content).toContain("# Lower");
  });

  it("ignores directory templates and returns null when absent", async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, ".github", "PULL_REQUEST_TEMPLATE"), { recursive: true });
    await writeFile(join(repo, ".github", "PULL_REQUEST_TEMPLATE", "feature.md"), "# Dir\n");
    // a directory literally at a candidate file path is also ignored
    await mkdir(join(repo, ".github", "pull_request_template.md"), { recursive: true });
    expect(findPullRequestTemplate(repo)).toBeNull();
    expect(findPullRequestTemplate(join(repo, "missing"))).toBeNull();
  });

  it("stripYamlFrontMatter leaves content without front matter untouched", () => {
    expect(stripYamlFrontMatter("# Hi\n")).toBe("# Hi\n");
    expect(stripYamlFrontMatter("---\nname: X\n---\n# Hi\n")).toContain("# Hi");
    expect(stripYamlFrontMatter("---\nunclosed\n")).toBe("---\nunclosed\n");
  });
});

describe("extractChecklistSections", () => {
  it("extracts sections whose body has task items, preserving titles, levels and prose", () => {
    const sections = extractChecklistSections(REPO_TEMPLATE);
    expect(sections.map((s) => s.title)).toEqual(["Checklist", "Security"]);
    expect(sections.map((s) => s.level)).toEqual([2, 2]);
    expect(sections[0]?.body).toContain("- [ ] `cargo fmt` and tests pass");
    expect(sections[1]?.body).toContain("Mark what this PR does.");
    expect(sections[1]?.body).toContain("- [ ] None of the above");
  });

  it("skips Linked Issue / What and why / How it was tested and sections without task items", () => {
    const sections = extractChecklistSections(REPO_TEMPLATE);
    const texts = checklistItemTexts(sections);
    expect(texts).not.toContain("Not extracted even though it has a task item");
    expect(texts).not.toContain("Also not extracted");
    expect(extractChecklistSections("# Title\n\nJust prose.\n")).toEqual([]);
    expect(extractChecklistSections("")).toEqual([]);
  });

  it("ignores headings and task items inside fenced code blocks", () => {
    const template = [
      "## Checklist",
      "",
      "- [ ] Real item",
      "",
      "```markdown",
      "## Fake heading",
      "- [ ] Fenced item",
      "```",
      "",
      "## Real section",
      "",
      "```",
      "- [ ] Only fenced, does not qualify",
      "```",
    ].join("\n");
    const sections = extractChecklistSections(template);
    expect(sections.map((s) => s.title)).toEqual(["Checklist"]);
    expect(checklistItemTexts(sections)).toEqual(["Real item"]);
  });

  it("accepts *, + and indented bullets and already-checked items", () => {
    const template = "### Checks\n\n* [X] Starred done\n+ [ ] Plus item\n  - [x] Nested done\n";
    const sections = extractChecklistSections(template);
    expect(sections.map((s) => s.title)).toEqual(["Checks"]);
    expect(sections[0]?.level).toBe(3);
    expect(checklistItemTexts(sections)).toEqual(["Starred done", "Plus item", "Nested done"]);
  });

  it("checklistItemTexts returns every item text in order across sections", () => {
    const sections = extractChecklistSections(REPO_TEMPLATE);
    expect(checklistItemTexts(sections)).toEqual([
      "`cargo fmt` and tests pass",
      "One change per PR",
      "Adds or bumps dependencies: which and why:",
      "Starts processes or opens network connections",
      "None of the above",
    ]);
  });
});

describe("renderChecklistSections", () => {
  const sections = extractChecklistSections(REPO_TEMPLATE);

  it("marks only the passed items and leaves the rest unchecked", () => {
    const rendered = renderChecklistSections(sections, [
      { item: "One change per PR" },
      { item: "None of the above" },
    ]);
    expect(rendered).toContain("## Checklist");
    expect(rendered).toContain("- [ ] `cargo fmt` and tests pass");
    expect(rendered).toContain("- [x] One change per PR");
    expect(rendered).toContain("- [ ] Starts processes or opens network connections");
    expect(rendered).toContain("- [x] None of the above");
    // section prose preserved
    expect(rendered).toContain("Mark what this PR does.");
  });

  it("appends a note directly after a colon-ending item and with an em dash otherwise", () => {
    const rendered = renderChecklistSections(sections, [
      { item: "Adds or bumps dependencies: which and why:", note: "Added serde." },
      { item: "Starts processes or opens network connections", note: "Spawns the gh CLI." },
    ]);
    expect(rendered).toContain("- [x] Adds or bumps dependencies: which and why: Added serde.");
    expect(rendered).toContain(
      "- [x] Starts processes or opens network connections — Spawns the gh CLI.",
    );
  });

  it("throws on an unknown item naming it and listing the available items", () => {
    expect(() =>
      renderChecklistSections(sections, [
        { item: "Does not exist" },
        { item: "One change per PR" },
      ]),
    ).toThrow(/Does not exist/);
    try {
      renderChecklistSections(sections, [{ item: "Does not exist" }]);
      expect.unreachable();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("One change per PR");
      expect(message).toContain("None of the above");
    }
  });

  it("renders all items unchecked when no checks are passed", () => {
    const rendered = renderChecklistSections(sections, []);
    expect(rendered).not.toContain("[x]");
    expect(rendered).toContain("- [ ] One change per PR");
  });
});

describe("markedChecksFromBody", () => {
  const sections = extractChecklistSections(REPO_TEMPLATE);

  it("round-trips rendered marks and notes", () => {
    const rendered = renderChecklistSections(sections, [
      { item: "One change per PR" },
      { item: "Adds or bumps dependencies: which and why:", note: "Added serde." },
      { item: "Starts processes or opens network connections", note: "Spawns the gh CLI." },
    ]);
    expect(markedChecksFromBody(sections, rendered)).toEqual([
      { item: "One change per PR" },
      { item: "Adds or bumps dependencies: which and why:", note: "Added serde." },
      { item: "Starts processes or opens network connections", note: "Spawns the gh CLI." },
    ]);
  });

  it("ignores unchecked items and checked items that match no known item", () => {
    const body = "- [ ] One change per PR\n- [x] Somebody else's item\n- [X] None of the above\n";
    expect(markedChecksFromBody(sections, body)).toEqual([{ item: "None of the above" }]);
  });

  it("in Type, skips only type-labelled rows and recovers other checks with notes", () => {
    const typeSections = extractChecklistSections(
      "## Type\n\n- [ ] `test` — tests only\n- [ ] `refactor` / `test` / `chore` — no behavior change\n- [ ] Breaking change\n\n## Test plan\n\n- [ ] Run integration tests\n",
    );
    const body = [
      "## Type",
      "",
      "- [x] `test` — tests only",
      "- [x] `refactor` / `test` / `chore` — no behavior change",
      "- [x] Breaking change — Public command renamed",
      "",
      "## Test plan",
      "",
      "- [ ] Run integration tests",
      "",
    ].join("\n");
    expect(markedChecksFromBody(typeSections, body)).toEqual([
      { item: "Breaking change", note: "Public command renamed" },
    ]);
  });

  it("prefers the longest matching item prefix", () => {
    const custom = extractChecklistSections("## C\n\n- [ ] CI\n- [ ] CI passes\n");
    expect(markedChecksFromBody(custom, "- [x] CI passes — all green\n- [x] CI\n")).toEqual([
      { item: "CI passes", note: "all green" },
      { item: "CI" },
    ]);
  });

  it("preserves meaningful spaces inside a Type-only checklist note", () => {
    const sections = extractChecklistSections("## Type\n\n- [ ] Breaking change\n");
    const checks = [{ item: "Breaking change", note: "Use `old  command` during migration" }];
    const published = renderChecklistSections(sections, checks);
    expect(published).toContain("- [x] Breaking change — Use `old  command` during migration");
    expect(renderChecklistSections(sections, markedChecksFromBody(sections, published))).toBe(
      published,
    );
  });
});

describe("markTypeCheckbox (S7)", () => {
  const TEMPLATE_WITH_CROSS_SECTION_ITEM = [
    "## Type",
    "",
    "- [ ] `feat` — new behavior",
    "- [ ] `fix` — bug fix",
    "- [ ] `refactor` / `test` / `chore` — no behavior change",
    "- [ ] **docs** — documentation only",
    "- [ ] Run the test suite before merging",
    "",
    "## Test plan",
    "",
    "- [ ] test integration against the remote sandbox",
    "- [ ] `test` the remote sandbox by hand",
    "",
  ].join("\n");

  it.each(["refactor", "test", "chore"] as const)(
    "marks the grouped Type row for %s and leaves other sections untouched",
    (type) => {
      const marked = markTypeCheckbox(TEMPLATE_WITH_CROSS_SECTION_ITEM, type);
      expect(marked).toContain("- [x] `refactor` / `test` / `chore` — no behavior change");
      expect(marked).toContain("- [ ] `feat` — new behavior");
      expect(marked).toContain("- [ ] `fix` — bug fix");
      expect(marked).toContain("- [ ] **docs** — documentation only");
      expect(marked).toContain("- [ ] Run the test suite before merging");
      // S7: a `test:` commit with checks: [] must never mark Test plan prose.
      expect(marked).toContain("- [ ] test integration against the remote sandbox");
      expect(marked).toContain("- [ ] `test` the remote sandbox by hand");
    },
  );

  it("still marks single backticked, plain and bold Type labels", () => {
    const template = [
      "## Type",
      "",
      "- [ ] `feat` — new behavior",
      "- [ ] fix — bug fix",
      "- [ ] **docs** — documentation only",
      "",
      "## Test plan",
      "",
      "- [ ] feat integration against the remote sandbox",
      "",
    ].join("\n");
    expect(markTypeCheckbox(template, "feat")).toContain("- [x] `feat` — new behavior");
    expect(markTypeCheckbox(template, "feat")).toContain(
      "- [ ] feat integration against the remote sandbox",
    );
    expect(markTypeCheckbox(template, "fix")).toContain("- [x] fix — bug fix");
    expect(markTypeCheckbox(template, "docs")).toContain("- [x] **docs** — documentation only");
  });
});

describe("generic base checklist", () => {
  it("exposes the five generic transversal items, all unchecked", () => {
    expect(GENERIC_CHECKLIST_ITEMS).toEqual([
      "CI passes (tests, lint, typecheck)",
      "Formatting checked",
      "No secrets or credentials added",
      "Behavior changes covered by tests",
      "No unrelated changes outside the requested scope",
    ]);
    const rendered = renderGenericChecklist();
    expect(rendered).toContain("## Checklist");
    for (const item of GENERIC_CHECKLIST_ITEMS) expect(rendered).toContain(`- [ ] ${item}`);
  });
});

describe("renderLayerBody composition (stacked-to-main)", () => {
  function bodyFor(index: number, extra: Record<string, unknown> = {}) {
    const layers = makeLayers();
    return renderLayerBody({
      layers,
      layer: layers[index] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
      issueNumber: 42,
      ...extra,
    });
  }

  it("renders What and why / How it was tested from each layer's own commit body", () => {
    const first = bodyFor(0);
    expect(first).toContain("## What and why");
    expect(first).toContain("why-core");
    expect(first).toContain("## How it was tested");
    expect(first).toContain("tested-core");
    expect(first).not.toContain("why-cli");
    const second = bodyFor(1);
    expect(second).toContain("why-cli");
    expect(second).toContain("tested-cli");
    expect(second).not.toContain("why-core");
  });

  it("uses the placeholder when a commit has no description sections", () => {
    const layers = makeLayers(false);
    const body = renderLayerBody({
      layers,
      layer: layers[0] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
    });
    expect(body).toContain("## What and why\n\n_Not provided in the commit description._");
    expect(body).toContain("## How it was tested\n\n_Not provided in the commit description._");
  });

  it("puts Linked Issue and the checklist only on the main (last) PR", () => {
    const first = bodyFor(0);
    const second = bodyFor(1);
    const last = bodyFor(2);
    expect(last).toContain("## Linked Issue\n\nCloses #42");
    expect(last.indexOf("## Linked Issue")).toBeLessThan(last.indexOf("## What and why"));
    expect(first).not.toContain("## Linked Issue");
    expect(first).not.toContain("Closes #42");
    expect(second).not.toContain("Closes #42");
    // generic checklist only on the main PR, at the very end after the generated block
    expect(last).toContain("## Checklist");
    expect(first).not.toContain("## Checklist");
    expect(second).not.toContain("Formatting checked");
    expect(last.indexOf("## Checklist")).toBeGreaterThan(
      last.indexOf("<!-- chained-pr:generated -->"),
    );
    expect(last.trimEnd().endsWith("- [ ] No unrelated changes outside the requested scope")).toBe(
      true,
    );
  });

  it("omits Linked Issue on the main PR when no issue was supplied", () => {
    const layers = makeLayers();
    const body = renderLayerBody({
      layers,
      layer: layers[2] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
    });
    expect(body).not.toContain("## Linked Issue");
    expect(body).not.toContain("Closes #");
  });

  it("appends extracted repo checklist sections at the very end, replacing the generic checklist", () => {
    const last = bodyFor(2, { repoTemplate: REPO_TEMPLATE });
    expect(last).toContain("## Security");
    expect(last).toContain("- [ ] None of the above");
    expect(last).not.toContain("Formatting checked");
    expect(last).not.toContain("Prose that is not a checklist section.");
    expect(last.indexOf("## How it was tested")).toBeLessThan(
      last.indexOf("<!-- chained-pr:generated -->"),
    );
    expect(last.indexOf("<!-- chained-pr:generated -->")).toBeLessThan(
      last.indexOf("## Checklist"),
    );
    expect(last.indexOf("## Security")).toBeGreaterThan(
      last.indexOf("<!-- chained-pr:generated -->"),
    );
    expect(last.trimEnd().endsWith("- [ ] None of the above")).toBe(true);
  });

  it("auto-marks the repo Type checkbox from the main layer commit type, checklists at the very end", () => {
    const last = bodyFor(2, {
      repoTemplate: REALISTIC_TEMPLATE,
      checks: [{ item: "Lint, type check and tests pass locally" }],
    });
    // layer 3 is `docs: document the thing`
    expect(last).toContain("- [x] `docs` — documentation only");
    expect(last).toContain("- [ ] `feat` — new behavior");
    expect(last).toContain("- [ ] `fix` — bug fix");
    expect(last).toContain("- [x] Lint, type check and tests pass locally");
    expect(last.indexOf("<!-- chained-pr:generated -->")).toBeLessThan(last.indexOf("## Type"));
    expect(last.indexOf("## Type")).toBeLessThan(last.indexOf("## Test plan"));
    expect(last.trimEnd().endsWith("- [ ] Docs and help text updated where behavior changed")).toBe(
      true,
    );
    expect(last).not.toContain("## This layer");
    expect(last).not.toContain("## Scope");
    expect(last).not.toContain("## Review notes");
  });

  it("marks repo checklist items from the checks input on the main PR only", () => {
    const last = bodyFor(2, {
      repoTemplate: REPO_TEMPLATE,
      checks: [
        { item: "One change per PR" },
        { item: "Adds or bumps dependencies: which and why:", note: "Added serde." },
      ],
    });
    expect(last).toContain("- [x] One change per PR");
    expect(last).toContain("- [x] Adds or bumps dependencies: which and why: Added serde.");
    expect(last).toContain("- [ ] Starts processes or opens network connections");
    const first = bodyFor(0, {
      repoTemplate: REPO_TEMPLATE,
      checks: [{ item: "One change per PR" }],
    });
    expect(first).not.toContain("## Checklist");
    expect(first).not.toContain("- [x] One change per PR");
  });

  it("throws on unknown checks against the repo sections before rendering", () => {
    expect(() => bodyFor(2, { repoTemplate: REPO_TEMPLATE, checks: [{ item: "Nope" }] })).toThrow(
      /Nope/,
    );
  });

  it("throws on checks when the repo has no checklist sections (generic items listed)", () => {
    expect(() => bodyFor(2, { checks: [{ item: "One change per PR" }] })).toThrow(
      /One change per PR/,
    );
    expect(() => bodyFor(2, { checks: [{ item: "One change per PR" }] })).toThrow(
      /Formatting checked/,
    );
  });
});

describe("renderLayerBody generated block (stacked-to-main)", () => {
  function bodyFor(index: number) {
    const layers = makeLayers();
    return renderLayerBody({
      layers,
      layer: layers[index] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
      issueNumber: 42,
    });
  }

  it("includes the full Chain Context table for the middle layer, with Main PR row", () => {
    const body = bodyFor(1);
    expect(body).toContain("| Chain | `feature/big` |");
    expect(body).toContain("| Main PR | #13 |");
    expect(body).not.toContain("| Tracker PR |");
    expect(body).toContain("| Position | 2 of 3 |");
    expect(body).toContain("| Base | `feat/add-the-core` |");
    expect(body).toContain("| Depends on | #11 |");
    expect(body).toContain("| Follow-up | #13 |");
    expect(body).not.toContain("| Depends on | `feat/add-the-core` |");
    expect(body).not.toContain("| Follow-up | `docs/document-the-thing` |");
    const layers = makeLayers().map((l) => ({ ...l, prNumber: null }));
    const pending = renderLayerBody({
      layers,
      layer: layers[1] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
    });
    expect(pending).toContain("| Depends on | — |");
    expect(pending).toContain("| Follow-up | — |");
    expect(body).toContain("changed lines / 400");
    expect(body).toContain(SHAS[1] as string);
    // overview: exactly one marker line, and it is this layer
    const diagramLines = body.split("\n").filter((l) => l.includes("📍"));
    expect(diagramLines).toHaveLength(1);
    expect(diagramLines[0]).toContain("#12");
    expect(diagramLines[0]).toContain("repair the cli");
    expect(body).not.toContain("## This layer");
    expect(body).not.toContain("## Scope");
    expect(body).not.toContain("## Review notes");
    expect(body).not.toContain("src/file-1.ts");
  });

  it("nests the Chain Overview one level per layer with 📍 on the current PR", () => {
    const body = bodyFor(1);
    expect(body).toContain(
      [
        "```text",
        "main",
        "    └── #11 add the core",
        "        📍 #12 repair the cli",
        "            └── #13 document the thing",
        "```",
      ].join("\n"),
    );
  });

  it("base and following PR bodies differ automatically", () => {
    const bodies = [bodyFor(0), bodyFor(1), bodyFor(2)];
    expect(new Set(bodies).size).toBe(3);
    expect(bodies[0]).toContain("| Position | 1 of 3 |");
    expect(bodies[0]).toContain("| Base | `main` |");
    expect(bodies[0]?.split("\n").find((l) => l.includes("📍"))).toContain("add the core");
    expect(bodies[2]).toContain("| Position | 3 of 3 |");
    expect(bodies[0]).not.toContain("## This layer");
    expect(bodies[1]).not.toContain("## Scope");
    expect(bodies[2]).not.toContain("## Review notes");
  });

  it("never rejects a layer over the 400-line review budget (S4)", () => {
    const layers = makeLayers().map((layer, i) =>
      i === 0
        ? {
            ...layer,
            files: [{ path: "src/huge.ts", status: "modified", additions: 900, deletions: 300 }],
          }
        : layer,
    );
    const body = renderLayerBody({
      layers,
      layer: layers[0] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
    });
    expect(body).toContain("1200 changed lines / 400");
    expect(body).not.toContain("## This layer");
  });

  it("renderChainDiagram roots the tree at the chain base override", () => {
    const layers = makeLayers();
    const diagram = renderChainDiagram(layers, {
      baseBranch: "dev",
      markerBranch: "feat/add-the-core",
    });
    expect(diagram).toBe(
      [
        "```text",
        "dev",
        "    📍 #11 add the core",
        "        └── #12 repair the cli",
        "            └── #13 document the thing",
        "```",
      ].join("\n"),
    );
  });
});

describe("renderLayerBody with feature-branch-chain", () => {
  it("uses Tracker PR row, no layer is main: no Linked Issue or checklist on layers", () => {
    const layers = makeLayers();
    for (const [index, layer] of layers.entries()) {
      const body = renderLayerBody({
        layers,
        layer,
        sourceBranch: "feature/big",
        strategy: "feature-branch-chain",
        trackerBranch: "feature/big-tracker",
        trackerPrNumber: 10,
        issueNumber: 42,
        repoTemplate: REPO_TEMPLATE,
        checks: [{ item: "One change per PR" }],
      });
      expect(body).toContain(`| Tracker PR | #10 |`);
      expect(body).not.toContain("| Main PR |");
      if (index === 0) {
        expect(body).toContain("| Base | `feature/big-tracker` |");
        expect(body).toContain("| Depends on | — |");
        expect(body).toContain("| Follow-up | #12 |");
      }
      if (index === 1) expect(body).toContain("| Depends on | #11 |");
      if (index === 2) expect(body).toContain("| Follow-up | — |");
      expect(body).not.toContain("Closes #42");
      expect(body).not.toContain("## Linked Issue");
      expect(body).not.toContain("## Checklist");
      expect(body).not.toContain("## Security");
      expect(body).not.toContain("- [x] One change per PR");
      expect(index).toBeGreaterThanOrEqual(0);
    }
  });

  it("nests the tracker under the root and each layer one level deeper", () => {
    const layers = makeLayers();
    const body = renderLayerBody({
      layers,
      layer: layers[1] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
    });
    expect(body).toContain(
      [
        "```text",
        "main",
        "    └── #10 feature/big-tracker (tracker, draft)",
        "        └── #11 add the core",
        "            📍 #12 repair the cli",
        "                └── #13 document the thing",
        "```",
      ].join("\n"),
    );
  });
});

describe("renderTrackerBody", () => {
  it("without body: compact one-line-per-layer list, no per-layer prose, with issue link, checklist, and the nested diagram", () => {
    const layers = makeLayers();
    const body = renderTrackerBody({
      layers,
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      baseBranch: "main",
      issueNumber: 42,
    });
    expect(body).toContain("## Linked Issue\n\nCloses #42");
    expect(body.indexOf("## Linked Issue")).toBeLessThan(body.indexOf("## What and why"));
    // Compact fallback (S3): one line per layer, no per-layer prose.
    expect(body).toContain("- #11 feat(core): add the core");
    expect(body).toContain("- #12 fix(cli): repair the cli");
    expect(body).toContain("- #13 docs: document the thing");
    for (const marker of ["why-core", "why-cli", "why-docs"]) expect(body).not.toContain(marker);
    for (const marker of ["tested-core", "tested-cli", "tested-docs"])
      expect(body).not.toContain(marker);
    expect(body).not.toContain("### feat(core): add the core");
    // generic checklist (no repo template), at the very end after the generated block
    expect(body).toContain("## Checklist");
    expect(body).toContain("- [ ] Formatting checked");
    expect(body.indexOf("## Checklist")).toBeGreaterThan(
      body.indexOf("<!-- chained-pr:generated -->"),
    );
    expect(body.trimEnd().endsWith("- [ ] No unrelated changes outside the requested scope")).toBe(
      true,
    );
    expect(body).not.toContain("## Layers");
    expect(body).toContain("#11 add the core");
    expect(body).toContain("#12 repair the cli");
    expect(body).toContain("#13 document the thing");
    expect(body).toContain("feat(core): add the core");
    // Tracker PR row, not Main PR
    expect(body).toContain("| Tracker PR | #10 (this tracker PR) |");
    expect(body).not.toContain("| Main PR |");
    // nested overview with 📍 on the tracker
    expect(body).toContain(
      [
        "```text",
        "main",
        "    📍 #10 feature/big-tracker (tracker, draft)",
        "        └── #11 add the core",
        "            └── #12 repair the cli",
        "                └── #13 document the thing",
        "```",
      ].join("\n"),
    );
  });

  it("marks repo checklist sections from checks and replaces the generic checklist", () => {
    const layers = makeLayers();
    const body = renderTrackerBody({
      layers,
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      baseBranch: "main",
      issueNumber: 42,
      repoTemplate: REPO_TEMPLATE,
      checks: [{ item: "Adds or bumps dependencies: which and why:", note: "Added serde." }],
    });
    expect(body).toContain("## Security");
    expect(body).toContain("- [x] Adds or bumps dependencies: which and why: Added serde.");
    expect(body).not.toContain("Formatting checked");
  });

  it("auto-marks Type checkboxes for the layer types on the tracker, at the very end", () => {
    const layers = makeLayers();
    const body = renderTrackerBody({
      layers,
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      baseBranch: "main",
      repoTemplate: REALISTIC_TEMPLATE,
      checks: [{ item: "Lint, type check and tests pass locally" }],
    });
    expect(body).toContain("- [x] `feat` — new behavior");
    expect(body).toContain("- [x] `fix` — bug fix");
    expect(body).toContain("- [x] `docs` — documentation only");
    expect(body).toContain("- [x] Lint, type check and tests pass locally");
    expect(body.indexOf("## Type")).toBeGreaterThan(body.indexOf("<!-- chained-pr:generated -->"));
    expect(body).not.toContain("## Layers");
  });

  it("throws on unknown checks for the tracker", () => {
    const layers = makeLayers();
    expect(() =>
      renderTrackerBody({
        layers,
        sourceBranch: "feature/big",
        trackerBranch: "feature/big-tracker",
        trackerPrNumber: 10,
        repoTemplate: REPO_TEMPLATE,
        checks: [{ item: "Nope" }],
      }),
    ).toThrow(/Nope/);
  });

  it("without body: layer prose never leaks into the compact fallback", () => {
    const layers = makeLayers();
    const partial = layers.map((layer, i) =>
      i === 1
        ? { ...layer, commit: { ...layer.commit, body: "What and why:\nwhy-cli only." } }
        : layer,
    );
    const body = renderTrackerBody({
      layers: partial,
      sourceBranch: "feature/big",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      baseBranch: "main",
    });
    expect(body).toContain("- #12 fix(cli): repair the cli");
    expect(body).not.toContain("why-cli only.");
    expect(body).not.toContain("_Not provided in the commit description._");
    expect(body).not.toContain("## Linked Issue");
  });

  it("with body: the tracker uses exactly the two chain sections (S2)", () => {
    const layers = makeLayers();
    const body = renderTrackerBody({
      layers,
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      baseBranch: "main",
      issueNumber: 42,
      body: ["Whole-chain why.", "Whole-chain tested."],
    });
    expect(body).toContain("## What and why\n\nWhole-chain why.");
    expect(body).toContain("## How it was tested\n\nWhole-chain tested.");
    expect(body.indexOf("## What and why")).toBeLessThan(body.indexOf("## How it was tested"));
    expect(body.indexOf("## How it was tested")).toBeLessThan(
      body.indexOf("<!-- chained-pr:generated -->"),
    );
    for (const marker of ["why-core", "why-cli", "tested-core", "tested-docs"])
      expect(body).not.toContain(marker);
    // Generated blocks unchanged.
    expect(body).toContain("## Chain Context");
    expect(body).toContain("| Tracker PR | #10 (this tracker PR) |");
    expect(body).toContain("## Checklist");
    expect(body).toContain("Closes #42");
  });

  it("rejects a malformed chain body naming the expected shape", () => {
    const layers = makeLayers();
    const base = {
      layers,
      sourceBranch: "feature/big",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
    };
    expect(() => renderTrackerBody({ ...base, body: ["only one"] as never })).toThrow(
      /body must be exactly two non-empty strings \[whatAndWhy, tested\]/,
    );
    expect(() => renderTrackerBody({ ...base, body: ["a", "b", "c"] as never })).toThrow(
      /body must be exactly two non-empty strings/,
    );
    expect(() => renderTrackerBody({ ...base, body: ["a", "  "] as never })).toThrow(
      /body must be exactly two non-empty strings/,
    );
    expect(() => renderTrackerBody({ ...base, body: "nope" as never })).toThrow(
      /body must be exactly two non-empty strings/,
    );
  });

  it("does not leak repo template prose that is not a checklist section", () => {
    const layers = makeLayers();
    const body = renderTrackerBody({
      layers,
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      baseBranch: "main",
      issueNumber: 42,
      repoTemplate: "# Repo tracker template\nKeep me\n",
    });
    expect(body).not.toContain("Keep me");
    expect(body).toContain("Closes #42");
  });
});

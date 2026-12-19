import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findPullRequestTemplate,
  renderLayerBody,
  renderTrackerBody,
  stripYamlFrontMatter,
} from "../../../lib/chained-pr/body.ts";
import { planLayers } from "../../../lib/chained-pr/layers.ts";

const SHAS = ["aaa1111aaaa1111", "bbb2222bbbb2222", "ccc3333cccc3333"];

function makeLayers() {
  const base = planLayers(
    [
      { sha: SHAS[0] as string, subject: "feat(core): add the core" },
      { sha: SHAS[1] as string, subject: "fix(cli): repair the cli" },
      { sha: SHAS[2] as string, subject: "docs: document the thing" },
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

describe("renderLayerBody with a repo template", () => {
  const repoTemplate = [
    "# Pull request",
    "",
    "## Type of change",
    "- [ ] `feat` New feature",
    "- [ ] `fix` Bug fix",
    "- [ ] `docs` Documentation",
    "",
    "## Checklist",
    "- [ ] I tested my changes",
    "",
  ].join("\n");

  it("keeps template text intact, marks only the layer type checkbox, appends generated block", () => {
    const layers = makeLayers();
    const body = renderLayerBody({
      layers,
      layer: layers[0] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
      baseBranch: "main",
      issueNumber: 42,
      repoTemplate,
    });
    // template sections untouched apart from the feat checkbox
    expect(body).toContain("## Checklist");
    expect(body).toContain("- [x] `feat` New feature");
    expect(body).toContain("- [ ] `fix` Bug fix");
    expect(body).toContain("- [ ] I tested my changes");
    // generated block present
    expect(body).toContain("## Chain Context");
    expect(body).toContain("feat/add-the-core");
    expect(body.indexOf("## Checklist")).toBeLessThan(body.indexOf("## Chain Context"));
  });

  it("marks the fix checkbox for a fix layer and not feat", () => {
    const layers = makeLayers();
    const body = renderLayerBody({
      layers,
      layer: layers[1] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "stacked-to-main",
      issueNumber: 42,
      repoTemplate,
    });
    expect(body).toContain("- [x] `fix` Bug fix");
    expect(body).toContain("- [ ] `feat` New feature");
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

  it("includes the full Chain Context table for the middle layer", () => {
    const body = bodyFor(1);
    expect(body).toContain("| Chain | `feature/big` |");
    expect(body).toContain("| Main PR | #13 |");
    expect(body).toContain("| Position | 2 of 3 |");
    expect(body).toContain("| Base | `feat/add-the-core` |");
    expect(body).toContain("| Depends on | `feat/add-the-core` |");
    expect(body).toContain("| Follow-up | `docs/document-the-thing` |");
    expect(body).toContain("changed lines / 400");
    expect(body).toContain(SHAS[1] as string);
    // overview diagram with the marker on this PR only
    const diagramLines = body.split("\n").filter((l) => l.includes("📍"));
    expect(diagramLines).toHaveLength(1);
    expect(diagramLines[0]).toContain("fix/repair-the-cli");
    // this layer commits + files table
    expect(body).toContain("fix(cli): repair the cli");
    expect(body).toContain("src/file-1.ts");
    expect(body).toContain("modified");
    expect(body).toContain("+20");
    expect(body).toContain("Total");
    // scope + review notes
    expect(body).toContain("Includes");
    expect(body).toContain("Excludes");
    expect(body).toMatch(/diff is this layer only/i);
  });

  it("links the issue only on the main (last) PR; others reference only the main PR number", () => {
    const first = bodyFor(0);
    const second = bodyFor(1);
    const last = bodyFor(2);
    expect(last).toContain("Closes #42");
    expect(first).not.toContain("Closes #42");
    expect(second).not.toContain("Closes #42");
    expect(first).not.toContain("#42");
    expect(second).not.toContain("#42");
    expect(first).toContain("#13");
    expect(second).toContain("#13");
  });

  it("base and following PR bodies differ automatically", () => {
    const bodies = [bodyFor(0), bodyFor(1), bodyFor(2)];
    expect(new Set(bodies).size).toBe(3);
    expect(bodies[0]).toContain("| Position | 1 of 3 |");
    expect(bodies[0]).toContain("| Base | `main` |");
    expect(bodies[0]).not.toContain("Depends on | `feat");
    expect(bodies[0]?.split("\n").find((l) => l.includes("📍"))).toContain("feat/add-the-core");
    expect(bodies[2]).toContain("| Position | 3 of 3 |");
    expect(bodies[2]).toContain("src/file-2.ts");
    expect(bodies[0]).not.toContain("src/file-2.ts");
    expect(bodies[1]).not.toContain("src/file-0.ts");
  });

  it("uses the plugin fallback template with variable sections when no repo template", () => {
    const body = bodyFor(0);
    expect(body).toContain("## Summary");
    expect(body).toContain("add the core");
    expect(body).toContain("## Chain Context");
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
    expect(body).toContain("src/huge.ts");
  });
});

describe("renderLayerBody with feature-branch-chain", () => {
  it("uses the tracker as base/main and never links the issue from a layer", () => {
    const layers = makeLayers();
    const body = renderLayerBody({
      layers,
      layer: layers[0] as (typeof layers)[number],
      sourceBranch: "feature/big",
      strategy: "feature-branch-chain",
      trackerBranch: "feature/big-tracker",
      trackerPrNumber: 10,
      issueNumber: 42,
    });
    expect(body).toContain("| Base | `feature/big-tracker` |");
    expect(body).toContain("| Main PR | #10 |");
    expect(body).not.toContain("Closes #42");
    expect(body).not.toContain("#42");
    expect(body).toContain("feature/big-tracker");
  });
});

describe("renderTrackerBody", () => {
  it("aggregates all layers with issue link and the full diagram", () => {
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
    expect(body).toContain("Closes #42");
    expect(body).toContain("feat/add-the-core");
    expect(body).toContain("fix/repair-the-cli");
    expect(body).toContain("docs/document-the-thing");
    expect(body).toContain("#11");
    expect(body).toContain("#12");
    expect(body).toContain("#13");
    expect(body).toContain("feat(core): add the core");
    // additions/deletions per layer: +10/-1, +20/-2, +30/-3
    expect(body).toContain("10");
    expect(body).toContain("20");
    expect(body).toContain("30");
    expect(body).toContain("📍");
    expect(body).toContain("feature/big-tracker");
  });

  it("preserves a repo template when present", () => {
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
    expect(body).toContain("# Repo tracker template");
    expect(body).toContain("Keep me");
    expect(body.indexOf("Keep me")).toBeLessThan(body.indexOf("Closes #42"));
  });
});

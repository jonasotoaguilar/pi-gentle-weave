import { describe, expect, it } from "vitest";
import { planLayers, slugifyDescription } from "../../../lib/chained-pr/layers.ts";

const BRANCH_RE = /^(feat|fix|chore|docs|style|refactor|perf|test|build|ci|revert)\/[a-z0-9._-]+$/;

describe("planLayers", () => {
  it("creates one layer per commit, in order, named type/slug(description)", () => {
    const layers = planLayers(
      [
        { sha: "aaa1111", subject: "feat(core): Add the Core Thing!" },
        { sha: "bbb2222", subject: "fix: repair  broken--thing" },
        { sha: "ccc3333", subject: "docs(readme.md): update it" },
      ],
      "feature/big",
    );
    expect(layers).toHaveLength(3);
    expect(layers.map((l) => l.branch)).toEqual([
      "feat/add-the-core-thing",
      "fix/repair-broken-thing",
      "docs/update-it",
    ]);
    for (const layer of layers) expect(layer.branch).toMatch(BRANCH_RE);
    expect(layers[0]).toMatchObject({
      index: 0,
      position: 1,
      title: "feat(core): Add the Core Thing!",
      sourceBranch: "feature/big",
      sha: "aaa1111",
      type: "feat",
      scope: "core",
      breaking: false,
      description: "Add the Core Thing!",
    });
    expect(layers[0]?.commit.sha).toBe("aaa1111");
    expect(layers[2]?.position).toBe(3);
  });

  it("carries each commit body on the layer commit, defaulting to empty", () => {
    const body = "What and why:\nWhy.\n\nHow it was tested:\nTested.";
    const layers = planLayers(
      [
        { sha: "aaa1111", subject: "feat: add thing", body },
        { sha: "bbb2222", subject: "fix: repair it" },
      ],
      "feature/big",
    );
    expect(layers[0]?.commit.body).toBe(body);
    expect(layers[1]?.commit.body).toBe("");
  });

  it("slugifies deterministically with an empty fallback", () => {
    expect(slugifyDescription("  Hello, World!  ")).toBe("hello-world");
    expect(slugifyDescription("a---b___c...d")).toBe("a-b___c...d");
    expect(slugifyDescription("!!!")).toBe("changes");
    expect(slugifyDescription("")).toBe("changes");
    expect(slugifyDescription("***")).toBe("changes");
  });

  it("dedupes branch collisions deterministically with -2/-3", () => {
    const layers = planLayers(
      [
        { sha: "aaa1111", subject: "feat: add thing" },
        { sha: "bbb2222", subject: "feat: Add Thing!" },
        { sha: "ccc3333", subject: "feat: add  thing" },
        { sha: "ddd4444", subject: "fix: add thing" },
      ],
      "feature/big",
    );
    expect(layers.map((l) => l.branch)).toEqual([
      "feat/add-thing",
      "feat/add-thing-2",
      "feat/add-thing-3",
      "fix/add-thing",
    ]);
  });

  it("never regroups or rejects by line budget (S4): many commits stay many layers", () => {
    const commits = Array.from({ length: 12 }, (_, i) => ({
      sha: `sha${i}`,
      subject: `feat: commit ${i}`,
    }));
    const layers = planLayers(commits, "feature/big");
    expect(layers).toHaveLength(12);
  });

  it("refuses branches with fewer than 2 commits pointing to a single PR", () => {
    expect(() => planLayers([{ sha: "aaa1111", subject: "feat: only" }], "feature/solo")).toThrow(
      /single PR/,
    );
    expect(() => planLayers([], "feature/solo")).toThrow(/single PR/);
    expect(() => planLayers([], "feature/solo")).toThrow(/feature\/solo/);
  });

  it("propagates commit rejections through planning", () => {
    expect(() =>
      planLayers(
        [
          { sha: "aaa1111", subject: "feat: ok" },
          { sha: "bad0001", subject: "Merge branch 'x'" },
        ],
        "feature/big",
      ),
    ).toThrow(/bad0001/);
  });
});

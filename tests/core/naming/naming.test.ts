import { describe, expect, it } from "vitest";
import { defaultConfig, type WorkspaceConfig } from "../../../lib/config.ts";
import {
  childPath,
  identifiedPath,
  resolveWorkspaceName,
  sanitizeBranchName,
  slugify,
  uniqueSlug,
} from "../../../lib/naming/index.ts";

const cfg = defaultConfig;

describe("slugify", () => {
  it("produces lowercase ASCII slugs", () => {
    expect(slugify("ODD Binding — Workspaces (v2)")).toBe("odd-binding-workspaces-v2");
    expect(slugify("  Hello, World!  ")).toBe("hello-world");
    expect(slugify("a--b__c")).toBe("a-b-c");
  });

  it("strips diacritics and rejects unicode leftovers", () => {
    expect(slugify("Café Réalisation")).toBe("cafe-realisation");
    expect(slugify("日本語")).toBe("");
    expect(slugify("emoji 🚀 launch")).toBe("emoji-launch");
  });

  it("bounds the length so directory names stay usable", () => {
    const slug = slugify("a".repeat(120));
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(hasNoEdgeHyphen(slug)).toBe(true);
  });
});

function hasNoEdgeHyphen(slug: string): boolean {
  return !slug.startsWith("-") && !slug.endsWith("-");
}

describe("uniqueSlug", () => {
  it("keeps a free base slug unchanged", () => {
    expect(uniqueSlug("odd-binding", new Set())).toBe("odd-binding");
    expect(uniqueSlug("odd-binding", ["other"])).toBe("odd-binding");
  });

  it("appends a deterministic counter on collision", () => {
    expect(uniqueSlug("odd-binding", ["odd-binding"])).toBe("odd-binding-2");
    expect(uniqueSlug("odd-binding", ["odd-binding", "odd-binding-2"])).toBe("odd-binding-3");
  });

  it("falls back to a stable base when the slug is empty", () => {
    expect(uniqueSlug("", [])).toBe("workspace");
    expect(uniqueSlug("", ["workspace"])).toBe("workspace-2");
    expect(uniqueSlug(slugify("日本語"), ["workspace"])).toBe("workspace-2");
  });
});

describe("layout calculators", () => {
  it("places identified workspaces under <parent>/.pi-worktrees/<project>/<slug>-<id>", () => {
    expect(identifiedPath("/repos/acme/app", "odd-binding", "a82f", cfg)).toBe(
      "/repos/acme/.pi-worktrees/app/odd-binding-a82f",
    );
  });

  it("places child worktrees under the project's own .children directory", () => {
    expect(childPath("/repos/acme/app", "7b21", cfg)).toBe(
      "/repos/acme/.pi-worktrees/app/.children/7b21",
    );
  });

  it("keeps the projects of one parent apart", () => {
    expect(identifiedPath("/repos/acme/app", "x", "a82f", cfg)).not.toBe(
      identifiedPath("/repos/acme/api", "x", "a82f", cfg),
    );
    expect(childPath("/repos/acme/app", "7b21", cfg)).not.toBe(
      childPath("/repos/acme/api", "7b21", cfg),
    );
  });

  it("never creates anything beside the project checkout", () => {
    const placed = [
      identifiedPath("/repos/acme/app", "slug", "a82f", cfg),
      childPath("/repos/acme/app", "id1", cfg),
    ];
    for (const path of placed) expect(path.startsWith("/repos/acme/app/")).toBe(false);
    for (const path of placed) expect(path).not.toMatch(/^\/repos\/acme\/app[^/]/);
  });

  it("honours a root relative to the primary checkout's parent", () => {
    const custom: WorkspaceConfig = { ...cfg, layout: { root: "trees" } };
    expect(identifiedPath("/repos/acme/app", "slug", "a82f", custom)).toBe(
      "/repos/acme/trees/app/slug-a82f",
    );
    expect(childPath("/repos/acme/app", "id1", custom)).toBe("/repos/acme/trees/app/.children/id1");
  });

  it("honours an absolute root", () => {
    const custom: WorkspaceConfig = { ...cfg, layout: { root: "/var/trees" } };
    expect(identifiedPath("/repos/acme/app", "slug", "a82f", custom)).toBe(
      "/var/trees/app/slug-a82f",
    );
    expect(childPath("/repos/acme/app", "id1", custom)).toBe("/var/trees/app/.children/id1");
  });

  it("rejects traversal in slugs, ids and short ids", () => {
    expect(() => identifiedPath("/repos/acme/app", "../evil", "a82f", cfg)).toThrow(/slug/i);
    expect(() => identifiedPath("/repos/acme/app", "ok", "../../evil", cfg)).toThrow(/short id/i);
    expect(() => childPath("/repos/acme/app", "..", cfg)).toThrow(/id/i);
  });
});

describe("resolveWorkspaceName", () => {
  it("lets a manual name always win", () => {
    expect(
      resolveWorkspaceName({
        manualName: "My Feature",
        odd: { path: "odd/tasks/pi-workspaces.md", title: "pi-workspaces" },
        current: { displayName: "workspace-a82f", namingSource: "provisional" },
      }),
    ).toEqual({ name: "My Feature", source: "manual", changed: true });
  });

  it("names a legacy provisional row from its ODD exactly once", () => {
    const first = resolveWorkspaceName({
      odd: { path: "odd/tasks/pi-workspaces.md", title: "pi-workspaces — build the extension" },
      current: { displayName: "workspace-a82f", namingSource: "provisional" },
    });
    expect(first).toEqual({
      name: "pi-workspaces-build-the-extension",
      source: "odd",
      changed: true,
    });

    const later = resolveWorkspaceName({
      odd: { path: "odd/tasks/another.md", title: "Another ODD" },
      current: { displayName: first.name, namingSource: "odd" },
    });
    expect(later).toEqual({ name: first.name, source: "odd", changed: false });
  });

  it("never renames a manual workspace automatically", () => {
    expect(
      resolveWorkspaceName({
        odd: { path: "odd/tasks/another.md", title: "Another ODD" },
        current: { displayName: "My Feature", namingSource: "manual" },
      }),
    ).toEqual({ name: "My Feature", source: "manual", changed: false });
  });

  it("derives the slug from the path when the ODD has no title", () => {
    expect(
      resolveWorkspaceName({
        odd: { path: "odd/tasks/pi-workspaces.md" },
        current: null,
      }),
    ).toEqual({ name: "pi-workspaces", source: "odd", changed: true });
  });

  it("keeps a legacy provisional name when the ODD identity yields no usable slug", () => {
    expect(
      resolveWorkspaceName({
        odd: { path: "odd/tasks/日本語.md" },
        current: { displayName: "workspace-a82f", namingSource: "provisional" },
      }),
    ).toEqual({ name: "workspace-a82f", source: "provisional", changed: false });
  });

  it("fails closed without any name source", () => {
    expect(() => resolveWorkspaceName({ current: null })).toThrow(/name/i);
  });

  it("rejects traversal in user-provided names", () => {
    expect(() => resolveWorkspaceName({ manualName: "../evil", current: null })).toThrow(/name/i);
    expect(() => resolveWorkspaceName({ manualName: "a/b", current: null })).toThrow(/name/i);
    expect(() => resolveWorkspaceName({ manualName: "a\\b", current: null })).toThrow(/name/i);
    expect(() => resolveWorkspaceName({ manualName: "..", current: null })).toThrow(/name/i);
    expect(() => resolveWorkspaceName({ manualName: "   ", current: null })).toThrow(/name/i);
  });
});

describe("sanitizeBranchName", () => {
  it("keeps valid branch names unchanged", () => {
    expect(sanitizeBranchName("workspace/a82f")).toBe("workspace/a82f");
    expect(sanitizeBranchName("feature/my-branch")).toBe("feature/my-branch");
  });

  it("replaces characters Git rejects", () => {
    expect(sanitizeBranchName("Feat One")).toBe("Feat-One");
    expect(sanitizeBranchName("a~b^c:d?e*f[g]h\\i")).toBe("a-b-c-d-e-f-g-h-i");
  });

  it("removes traversal and forbidden dot sequences", () => {
    expect(sanitizeBranchName("feature/../x")).toBe("feature/-/x");
    expect(sanitizeBranchName("bad..name")).toBe("bad-name");
    expect(sanitizeBranchName("trail.")).toBe("trail");
  });

  it("strips leading and trailing separators", () => {
    expect(sanitizeBranchName("-lead")).toBe("lead");
    expect(sanitizeBranchName("/lead/")).toBe("lead");
  });

  it("rejects names that sanitize to nothing", () => {
    expect(() => sanitizeBranchName("")).toThrow(/branch name/i);
    expect(() => sanitizeBranchName("   ")).toThrow(/branch name/i);
    expect(() => sanitizeBranchName("...")).toThrow(/branch name/i);
    expect(() => sanitizeBranchName("~^:?*[]")).toThrow(/branch name/i);
  });
});

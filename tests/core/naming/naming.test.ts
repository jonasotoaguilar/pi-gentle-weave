import { describe, expect, it } from "vitest";
import { defaultConfig, type WorkspaceConfig } from "../../../src/core/config.ts";
import {
  childPath,
  identifiedPath,
  provisionalBranch,
  provisionalName,
  provisionalPath,
  resolveWorkspaceName,
  sanitizeBranchName,
  slugify,
  uniqueSlug,
} from "../../../src/core/naming/index.ts";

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

describe("provisional names and branches", () => {
  it("builds workspace-<id> names", () => {
    expect(provisionalName("a82f")).toBe("workspace-a82f");
  });

  it("builds the configured provisional branch", () => {
    expect(provisionalBranch("workspace/", "a82f")).toBe("workspace/a82f");
    expect(provisionalBranch("ws", "a82f")).toBe("wsa82f");
  });

  it("rejects a short id that could escape the directory", () => {
    expect(() => provisionalName("../a82f")).toThrow(/short id/i);
    expect(() => provisionalName("a/b")).toThrow(/short id/i);
    expect(() => provisionalBranch("workspace/", "..")).toThrow(/short id/i);
  });
});

describe("layout calculators", () => {
  it("places provisional workspaces under <parent>/.pi-worktrees/<project>-<id>", () => {
    expect(provisionalPath("/repos/acme/app", "a82f", cfg)).toBe(
      "/repos/acme/.pi-worktrees/app-a82f",
    );
  });

  it("places identified workspaces under <parent>/<project>-worktrees/<slug>-<id>", () => {
    expect(identifiedPath("/repos/acme/app", "odd-binding", "a82f", cfg)).toBe(
      "/repos/acme/app-worktrees/odd-binding-a82f",
    );
  });

  it("places child worktrees under the configured child root", () => {
    expect(childPath("/repos/acme/app", "7b21", cfg)).toBe(
      "/repos/acme/.pi-worktrees/.children/app-7b21",
    );
  });

  it("honours configured layout roots", () => {
    const custom: WorkspaceConfig = {
      ...cfg,
      layout: { provisionalDir: "tmp/ws", identifiedDirSuffix: "-ws", childRoot: "tmp/children" },
    };
    expect(provisionalPath("/repos/acme/app", "a82f", custom)).toBe("/repos/acme/tmp/ws/app-a82f");
    expect(identifiedPath("/repos/acme/app", "slug", "a82f", custom)).toBe(
      "/repos/acme/app-ws/slug-a82f",
    );
    expect(childPath("/repos/acme/app", "id1", custom)).toBe("/repos/acme/tmp/children/app-id1");
  });

  it("rejects traversal in slugs, ids and short ids", () => {
    expect(() => provisionalPath("/repos/acme/app", "../evil", cfg)).toThrow(/short id/i);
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

  it("applies automatic ODD naming exactly once", () => {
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

  it("keeps the provisional name when the ODD identity yields no usable slug", () => {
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

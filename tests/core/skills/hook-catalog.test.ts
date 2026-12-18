import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_FILE_ENV,
  catalogFile,
  entryFromManifest,
  formatCatalog,
  manifestOfEntry,
  manifestsOf,
  mergeCatalog,
  parseCatalog,
  prepareCatalog,
  readCatalogText,
  writeCatalogFile,
} from "../../../lib/skills/hook-catalog.ts";
import type { SkillEntry, TriggerManifest } from "../../../lib/skills/skill-triggers.ts";
import { emptyManifest } from "../../../lib/skills/skill-triggers.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hook-catalog-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function skill(overrides: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: "chained-gh",
    filePath: "/skills/chained-gh/SKILL.md",
    baseDir: "/skills/chained-gh",
    ...overrides,
  };
}

function manifestWith(overrides: Partial<TriggerManifest> = {}): TriggerManifest {
  return { ...emptyManifest(), ...overrides };
}

describe("catalogFile", () => {
  it("prefers the explicit file, then the env override, then ~/.agents/hooks.json", () => {
    const home = tempDir();
    vi.stubEnv("HOME", home);
    vi.stubEnv(CATALOG_FILE_ENV, "/tmp/from-env/hooks.json");
    expect(catalogFile({ file: "/tmp/explicit.json" })).toBe("/tmp/explicit.json");
    expect(catalogFile()).toBe("/tmp/from-env/hooks.json");
    vi.stubEnv(CATALOG_FILE_ENV, "");
    expect(catalogFile()).toBe(path.join(home, ".agents", "hooks.json"));
  });
});

describe("readCatalogText / parseCatalog / formatCatalog", () => {
  it("reads a regular file, rejects directories and >256 KiB", () => {
    const dir = tempDir();
    const file = path.join(dir, "hooks.json");
    writeFileSync(file, "{}");
    expect(readCatalogText(file)).toBe("{}");
    expect(readCatalogText(dir)).toBeNull();
    expect(readCatalogText(path.join(dir, "missing.json"))).toBeNull();
    writeFileSync(path.join(dir, "big.json"), "x".repeat(256 * 1024 + 1));
    expect(readCatalogText(path.join(dir, "big.json"))).toBeNull();
  });

  it("parses only JSON plain objects", () => {
    expect(parseCatalog('{"a":1}')).toEqual({ a: 1 });
    expect(parseCatalog("[1]")).toBeNull();
    expect(parseCatalog('"x"')).toBeNull();
    expect(parseCatalog("null")).toBeNull();
    expect(parseCatalog("{bad")).toBeNull();
    expect(parseCatalog(null)).toBeNull();
  });

  it("formats with 2-space JSON and a trailing newline", () => {
    expect(formatCatalog({ a: { enabled: true } })).toBe(
      '{\n  "a": {\n    "enabled": true\n  }\n}\n',
    );
  });
});

describe("writeCatalogFile", () => {
  it("creates parent directories and writes atomically without temp leftovers", () => {
    const dir = path.join(tempDir(), "nested", ".agents");
    const file = path.join(dir, "hooks.json");
    expect(writeCatalogFile(file, "{}\n")).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    expect(readdirSync(dir)).toEqual(["hooks.json"]);
    expect(writeCatalogFile(file, '{"a":1}\n')).toBe(true);
    expect(readFileSync(file, "utf8")).toBe('{"a":1}\n');
  });

  it("returns false instead of throwing on an unwritable target", () => {
    const dir = tempDir();
    expect(writeCatalogFile(dir, "{}")).toBe(false); // a directory cannot be renamed over
    expect(existsSync(dir)).toBe(true);
  });
});

describe("manifestOfEntry", () => {
  it("maps pretool to before and posttool to after, prompt verbatim", () => {
    expect(
      manifestOfEntry({
        enabled: true,
        path: "/s/SKILL.md",
        prompt: ["pr"],
        pretool: { bash: ["git push"], read: ["**/*.md"] },
        posttool: { edit: ["src/**"] },
      }),
    ).toEqual({
      bash: [{ when: "before", match: ["git push"] }],
      read: [{ when: "before", match: ["**/*.md"] }],
      write: [],
      edit: [{ when: "after", match: ["src/**"] }],
      prompt: ["pr"],
    });
  });

  it("rejects disabled, non-boolean enabled, missing path, and unknown keys", () => {
    expect(manifestOfEntry({ enabled: false, path: "/s" })).toBeNull();
    expect(manifestOfEntry({ enabled: "yes", path: "/s" })).toBeNull();
    expect(manifestOfEntry({ enabled: true })).toBeNull();
    expect(manifestOfEntry({ enabled: true, path: 42 })).toBeNull();
    expect(manifestOfEntry({ enabled: true, path: "/s", extra: 1 })).toBeNull();
    expect(manifestOfEntry(null)).toBeNull();
    expect(manifestOfEntry("nope")).toBeNull();
  });

  it("rejects malformed prompt, phases, tool keys, and values", () => {
    expect(manifestOfEntry({ path: "/s", prompt: "pr" })).toBeNull();
    expect(manifestOfEntry({ path: "/s", prompt: [1] })).toBeNull();
    expect(manifestOfEntry({ path: "/s", pretool: { shell: ["x"] } })).toBeNull();
    expect(manifestOfEntry({ path: "/s", pretool: { bash: "x" } })).toBeNull();
    expect(manifestOfEntry({ path: "/s", posttool: ["x"] })).toBeNull();
    expect(manifestOfEntry({ path: "/s", posttool: { edit: [1] } })).toBeNull();
  });

  it("defaults missing fields to empty without enabled", () => {
    expect(manifestOfEntry({ path: "/s" })).toEqual(emptyManifest());
    expect(manifestOfEntry({ enabled: true, path: "/s" })).toEqual(emptyManifest());
  });
});

describe("manifestsOf", () => {
  it("keeps valid siblings and skips disabled or malformed entries", () => {
    const manifests = manifestsOf({
      good: { path: "/g", prompt: ["a"] },
      off: { enabled: false, path: "/o", prompt: ["b"] },
      bad: { path: "/b", nope: true },
      ugly: 42,
    });
    expect(Object.keys(manifests)).toEqual(["good"]);
    expect(manifests.good?.prompt).toEqual(["a"]);
    expect(manifestsOf(null)).toEqual({});
    expect(manifestsOf(undefined)).toEqual({});
  });
});

describe("entryFromManifest", () => {
  it("builds the flat entry with only non-empty tool keys", () => {
    const manifest = manifestWith({
      prompt: ["pr"],
      bash: [
        { when: "before", match: ["git push", "git push"] },
        { when: "after", match: ["npm test"] },
      ],
      write: [{ when: "after", match: [] }],
    });
    expect(entryFromManifest("/s/SKILL.md", manifest)).toEqual({
      enabled: true,
      path: "/s/SKILL.md",
      prompt: ["pr"],
      pretool: { bash: ["git push"] },
      posttool: { bash: ["npm test"] },
    });
  });

  it("handles a null manifest with empty lists", () => {
    expect(entryFromManifest("/s/SKILL.md", null)).toEqual({
      enabled: true,
      path: "/s/SKILL.md",
      prompt: [],
      pretool: {},
      posttool: {},
    });
  });
});

const ghManifest = manifestWith({
  prompt: ["pr"],
  bash: [
    { when: "before", match: ["git push"] },
    { when: "after", match: ["gh pr create"] },
  ],
});

describe("mergeCatalog", () => {
  it("lists every discovered skill in a new document", () => {
    const merged = mergeCatalog({}, [skill()], { manifests: { "chained-gh": ghManifest } });
    expect(merged).toEqual({
      "chained-gh": {
        enabled: true,
        path: "/skills/chained-gh/SKILL.md",
        prompt: ["pr"],
        pretool: { bash: ["git push"] },
        posttool: { bash: ["gh pr create"] },
      },
    });
  });

  it("is additive: preserves user hooks, values, unknown keys, enabled:false, and order", () => {
    const document = {
      manual: { enabled: true, path: "/m/SKILL.md", custom: "keep" },
      "chained-gh": {
        enabled: false,
        path: "/old/SKILL.md",
        prompt: ["manual phrase"],
        pretool: { bash: ["user cmd"], weird: ["keep me"] },
        posttool: {},
        note: "do not touch",
      },
    };
    const merged = mergeCatalog(
      document,
      [skill(), skill({ name: "new-one", filePath: "/n/SKILL.md", baseDir: "/n" })],
      {
        manifests: { "chained-gh": ghManifest, "new-one": null },
      },
    );
    expect(Object.keys(merged)).toEqual(["manual", "chained-gh", "new-one"]);
    expect(merged["chained-gh"]).toEqual({
      enabled: false,
      path: "/skills/chained-gh/SKILL.md",
      prompt: ["manual phrase", "pr"],
      pretool: { bash: ["user cmd", "git push"], weird: ["keep me"] },
      posttool: { bash: ["gh pr create"] },
      note: "do not touch",
    });
    expect(merged.manual).toEqual({ enabled: true, path: "/m/SKILL.md", custom: "keep" });
    expect(merged["new-one"]).toEqual({
      enabled: true,
      path: "/n/SKILL.md",
      prompt: [],
      pretool: {},
      posttool: {},
    });
    // Input document is not mutated.
    expect(document["chained-gh"]?.prompt).toEqual(["manual phrase"]);
  });

  it("adds no duplicates on re-merge and keeps a boolean enabled, defaults others to true", () => {
    const once = mergeCatalog({}, [skill()], { manifests: { "chained-gh": ghManifest } });
    const twice = mergeCatalog(once, [skill()], { manifests: { "chained-gh": ghManifest } });
    expect(twice).toEqual(once);

    const weird = mergeCatalog(
      { "chained-gh": { enabled: "yes", path: "/old", prompt: [], pretool: {}, posttool: {} } },
      [skill()],
      { manifests: { "chained-gh": null } },
    );
    expect(weird["chained-gh"]).toMatchObject({
      enabled: true,
      path: "/skills/chained-gh/SKILL.md",
    });
  });

  it("skips disabled and incomplete skills", () => {
    const merged = mergeCatalog(
      {},
      [
        skill({ name: "off", disableModelInvocation: true }),
        skill({ name: "" }),
        { name: "x", filePath: "", baseDir: "/x" },
        { name: "y", filePath: "/y/SKILL.md", baseDir: "" },
        skill(),
      ],
      { manifests: { "chained-gh": ghManifest } },
    );
    expect(Object.keys(merged)).toEqual(["chained-gh"]);
  });

  it("reads manifests from skill folders via readManifest by default", () => {
    const calls: string[] = [];
    const merged = mergeCatalog({}, [skill()], {
      readManifest: (file) => {
        calls.push(file);
        return JSON.stringify({ prompt: ["folder pr"], bash: ["git push"] });
      },
    });
    expect(calls).toEqual([path.join("/skills/chained-gh", "hooks", "triggers.json")]);
    expect(merged["chained-gh"]).toMatchObject({
      prompt: ["folder pr"],
      posttool: { bash: ["git push"] },
    });
  });

  it("preserves a malformed existing entry untouched", () => {
    const merged = mergeCatalog({ "chained-gh": "hand-written" }, [skill()], {
      manifests: { "chained-gh": ghManifest },
    });
    expect(merged["chained-gh"]).toBe("hand-written");
  });
});

describe("prepareCatalog", () => {
  it("creates the catalog formatted with every skill listed", () => {
    const dir = tempDir();
    const file = path.join(dir, ".agents", "hooks.json");
    const doc = prepareCatalog([skill()], {
      file,
      manifests: { "chained-gh": ghManifest },
    });
    expect(doc).not.toBeNull();
    const text = readFileSync(file, "utf8");
    expect(text).toBe(formatCatalog(doc as never));
    expect(JSON.parse(text)).toMatchObject({
      "chained-gh": { enabled: true, path: "/skills/chained-gh/SKILL.md", prompt: ["pr"] },
    });
    expect(text.endsWith("}\n")).toBe(true);
  });

  it("updates an existing catalog additively and reformats it", () => {
    const dir = tempDir();
    const file = path.join(dir, "hooks.json");
    writeFileSync(file, '{"held":{ "enabled":false, "path":"/h", "prompt":["mine"] }}');
    const doc = prepareCatalog([skill()], { file, manifests: { "chained-gh": ghManifest } });
    const text = readFileSync(file, "utf8");
    expect(text).toContain('"held"');
    expect(text).toContain('"mine"');
    expect(text).toContain('"enabled": false');
    expect(JSON.parse(text)["chained-gh"].pretool).toEqual({ bash: ["git push"] });
    expect(doc?.held).toMatchObject({ enabled: false, prompt: ["mine"] });
  });

  it("leaves an invalid existing document byte-untouched and returns null", () => {
    const dir = tempDir();
    const file = path.join(dir, "hooks.json");
    const original = "{not json at all";
    writeFileSync(file, original);
    expect(prepareCatalog([skill()], { file, manifests: {} })).toBeNull();
    expect(readFileSync(file, "utf8")).toBe(original);

    writeFileSync(file, '["array"]');
    expect(prepareCatalog([skill()], { file, manifests: {} })).toBeNull();
    expect(readFileSync(file, "utf8")).toBe('["array"]');
  });

  it("writes only when the formatted text changed", () => {
    const dir = tempDir();
    const file = path.join(dir, "hooks.json");
    const writeCatalog = vi.fn(() => true);
    const existing = formatCatalog(
      mergeCatalog({}, [skill()], { manifests: { "chained-gh": ghManifest } }),
    );
    const doc = prepareCatalog([skill()], {
      file,
      manifests: { "chained-gh": ghManifest },
      readCatalog: () => existing,
      writeCatalog,
    });
    expect(doc).not.toBeNull();
    expect(writeCatalog).not.toHaveBeenCalled();

    prepareCatalog([skill()], {
      file,
      manifests: { "chained-gh": ghManifest },
      readCatalog: () => "{}",
      writeCatalog,
    });
    expect(writeCatalog).toHaveBeenCalledTimes(1);
  });

  it("never throws on garbage inputs", () => {
    const dir = tempDir();
    const file = path.join(dir, "hooks.json");
    expect(() =>
      prepareCatalog(null as never, {
        file,
        readCatalog: () => {
          throw new Error("x");
        },
      }),
    ).not.toThrow();
    expect(() => mergeCatalog(null, null as never)).not.toThrow();
    expect(() => manifestsOf("x" as never)).not.toThrow();
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    void existsSync;
  });
});

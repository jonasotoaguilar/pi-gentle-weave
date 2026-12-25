import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkillEntry, TriggerManifest } from "../../../lib/skills/skill-triggers.ts";
import {
  buildTriggerIndex,
  createTriggerSession,
  emptyManifest,
  freshSkills,
  globMatches,
  KINDS,
  MANIFEST_DIR,
  MANIFEST_NAME,
  manifestFileIn,
  noteBashCall,
  noteBashCommand,
  notePrompt,
  noteReadFirstCall,
  noteSkillRead,
  noteToolCall,
  noteToolResult,
  noteUserInput,
  PATH_KINDS,
  parseManifestObject,
  parseTriggersManifest,
  readManifestDefault,
  reminderText,
  setSkills,
  WHEN_AFTER,
  WHEN_BEFORE,
} from "../../../lib/skills/skill-triggers.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "skill-triggers-"));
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
    filePath: "SKILL.md",
    baseDir: "/skills/chained-gh",
    ...overrides,
  };
}

function manifestWith(overrides: Partial<TriggerManifest> = {}): TriggerManifest {
  return { ...emptyManifest(), ...overrides };
}

function sessionWith(entries: SkillEntry[], manifests: Record<string, TriggerManifest | null>) {
  const session = createTriggerSession();
  setSkills(session, entries, { manifests });
  return session;
}

const names = (entries: readonly { name: string }[]): string[] => entries.map((e) => e.name);

describe("constants", () => {
  it("exposes the manifest location and phases", () => {
    expect(MANIFEST_DIR).toBe("hooks");
    expect(MANIFEST_NAME).toBe("triggers.json");
    expect(WHEN_BEFORE).toBe("before");
    expect(WHEN_AFTER).toBe("after");
    expect(KINDS).toEqual(["bash", "read", "write", "edit"]);
    expect(PATH_KINDS).toEqual(["read", "write", "edit"]);
    expect(manifestFileIn("/a/b")).toBe(path.join("/a/b", "hooks", "triggers.json"));
  });
});

describe("parseManifestObject", () => {
  it("parses bare strings as after rules and objects with when", () => {
    const parsed = parseManifestObject({
      bash: ["git push", { match: ["npm Ci"], when: "before" }],
      read: ["**/*.md"],
      prompt: ["Chained PR"],
    });
    expect(parsed).toEqual({
      bash: [
        { when: "after", match: ["git push"] },
        { when: "before", match: ["npm Ci"] },
      ],
      read: [{ when: "after", match: ["**/*.md"] }],
      write: [],
      edit: [],
      prompt: ["Chained PR"],
      readFirst: [],
    });
  });

  it("parses canonical readFirst, including a readFirst-only document", () => {
    expect(parseManifestObject({ readFirst: ["comments_audit"] })).toEqual(
      manifestWith({ readFirst: ["comments_audit"] }),
    );
    expect(
      parseManifestObject({
        enabled: true,
        prompt: [],
        pretool: {},
        posttool: {},
        readFirst: ["comments_audit", "other_tool"],
      }),
    ).toEqual(manifestWith({ enabled: true, readFirst: ["comments_audit", "other_tool"] }));
  });

  it("rejects the whole document for a malformed readFirst or an unknown sibling key", () => {
    expect(parseManifestObject({ readFirst: "comments_audit" })).toBeNull();
    expect(parseManifestObject({ readFirst: [""] })).toBeNull();
    expect(parseManifestObject({ readFirst: ["  "] })).toBeNull();
    expect(parseManifestObject({ readFirst: [42] })).toBeNull();
    expect(parseManifestObject({ readFirst: ["comments_audit"], bogus: [] })).toBeNull();
    expect(
      parseManifestObject({ enabled: true, posttool: {}, readFirst: ["comments_audit"], nope: 1 }),
    ).toBeNull();
  });

  it("defaults missing keys to empty", () => {
    expect(parseManifestObject({})).toEqual(emptyManifest());
  });

  it("rejects the whole document for an unknown top-level key", () => {
    expect(parseManifestObject({ bash: [], bogus: [] })).toBeNull();
    expect(parseManifestObject({ prompt: [], shell: [] })).toBeNull();
  });

  it("rejects the whole document for an unknown entry key", () => {
    expect(parseManifestObject({ bash: [{ match: ["x"], extra: 1 }] })).toBeNull();
  });

  it("rejects invalid entry shapes", () => {
    expect(parseManifestObject({ bash: [{ when: "before" }] })).toBeNull();
    expect(parseManifestObject({ bash: [{ match: "x" }] })).toBeNull();
    expect(parseManifestObject({ bash: [{ match: ["x"], when: " during " }] })).toBeNull();
    expect(parseManifestObject({ bash: [{ match: ["x"], when: "during" }] })).toBeNull();
    expect(parseManifestObject({ bash: [42] })).toBeNull();
    expect(parseManifestObject({ bash: "git push" })).toBeNull();
  });

  it("rejects a non-string-array prompt and non-object documents", () => {
    expect(parseManifestObject({ prompt: "pr" })).toBeNull();
    expect(parseManifestObject({ prompt: [1] })).toBeNull();
    expect(parseManifestObject(null)).toBeNull();
    expect(parseManifestObject([])).toBeNull();
    expect(parseManifestObject("x")).toBeNull();
  });
});

describe("parseTriggersManifest", () => {
  it("parses JSON text and rejects invalid JSON", () => {
    expect(parseTriggersManifest('{"prompt":["a"]}')).toEqual(manifestWith({ prompt: ["a"] }));
    expect(parseTriggersManifest("{nope")).toBeNull();
    expect(parseTriggersManifest("")).toBeNull();
    expect(parseTriggersManifest("[1,2]")).toBeNull();
    expect(parseTriggersManifest(null)).toBeNull();
  });
});

describe("readManifestDefault", () => {
  it("reads a regular file and returns null for missing or directory paths", () => {
    const dir = tempDir();
    const file = path.join(dir, "triggers.json");
    writeFileSync(file, '{"prompt":[]}');
    expect(readManifestDefault(file)).toBe('{"prompt":[]}');
    expect(readManifestDefault(path.join(dir, "missing.json"))).toBeNull();
    expect(readManifestDefault(dir)).toBeNull();
  });

  it("returns null above 16 KiB and accepts exactly 16 KiB", () => {
    const dir = tempDir();
    const exact = path.join(dir, "exact.json");
    writeFileSync(exact, "x".repeat(16 * 1024));
    expect(readManifestDefault(exact)).toHaveLength(16 * 1024);
    const over = path.join(dir, "over.json");
    writeFileSync(over, "x".repeat(16 * 1024 + 1));
    expect(readManifestDefault(over)).toBeNull();
  });
});

describe("buildTriggerIndex", () => {
  it("reads hooks/triggers.json from the skill folder by default", () => {
    const base = tempDir();
    mkdirSync(path.join(base, "hooks"), { recursive: true });
    writeFileSync(
      path.join(base, "hooks", "triggers.json"),
      JSON.stringify({ bash: [{ match: ["GIT   Push"], when: "before" }], prompt: ["Café PR"] }),
    );
    const [entry] = buildTriggerIndex([{ name: "s", filePath: "SKILL.md", baseDir: base }]);
    expect(entry?.bash).toEqual([{ when: "before", fragments: ["git push"] }]);
    expect(entry?.prompt).toEqual(["cafe pr"]);
    expect(entry?.absPath).toBe(path.resolve(base, "SKILL.md"));
    expect(entry?.path).toBe("SKILL.md");
  });

  it("reads no skill folder when manifests are supplied (catalog mode)", () => {
    const readManifest = vi.fn(() => {
      throw new Error("must not read folders");
    });
    const indexed = buildTriggerIndex([skill(), skill({ name: "other" })], {
      manifests: { "chained-gh": manifestWith({ prompt: ["pr"] }) },
      readManifest,
    });
    expect(readManifest).not.toHaveBeenCalled();
    expect(indexed[0]?.prompt).toEqual(["pr"]);
    expect(indexed[0]?.readFirst).toEqual([]);
    expect(indexed[1]?.prompt).toEqual([]);
    expect(indexed[1]?.bash).toEqual([]);
  });

  it("skips disabled and incomplete skills and keeps path fragments raw", () => {
    const indexed = buildTriggerIndex(
      [
        skill({ name: "off", disableModelInvocation: true }),
        skill({ name: "" }),
        { name: "nofile", filePath: "", baseDir: "/x" },
        { name: "nodir", filePath: "SKILL.md", baseDir: "" },
        skill(),
      ],
      {
        manifests: {
          "chained-gh": manifestWith({
            read: [{ when: "after", match: ["**/README.md"] }],
            bash: [{ when: "before", match: ["  GIT   PUSH "] }],
          }),
        },
      },
    );
    expect(names(indexed)).toEqual(["chained-gh"]);
    expect(indexed[0]?.readFirst).toEqual([]);
    expect(indexed[0]?.read).toEqual([{ when: "after", fragments: ["**/README.md"] }]);
    expect(indexed[0]?.bash).toEqual([{ when: "before", fragments: ["git push"] }]);
  });

  it("uses an injected readManifest and tolerates it throwing", () => {
    const seen: string[] = [];
    const indexed = buildTriggerIndex([skill()], {
      readManifest: (file) => {
        seen.push(file);
        return '{"prompt":["hello"]}';
      },
    });
    expect(seen).toEqual([manifestFileIn("/skills/chained-gh")]);
    expect(indexed[0]?.prompt).toEqual(["hello"]);

    const throwing = buildTriggerIndex([skill()], {
      readManifest: () => {
        throw new Error("boom");
      },
    });
    expect(throwing[0]?.prompt).toEqual([]);
  });
});

describe("session registration", () => {
  it("adds trigger-bearing skills, marks all fresh known, and never re-adds", () => {
    const session = createTriggerSession();
    const skills = [skill(), skill({ name: "plain" })];
    const added = setSkills(session, skills, {
      manifests: { "chained-gh": manifestWith({ prompt: ["pr"] }), plain: null },
    });
    expect(added).toEqual(["chained-gh"]);
    expect([...session.pending.keys()]).toEqual(["chained-gh"]);
    expect(session.known.has("plain")).toBe(true);
    expect(setSkills(session, skills, { manifests: {} })).toEqual([]);
    expect(freshSkills(session, skills)).toEqual([]);
  });

  it("skips settled skills when re-registered under a fresh session view", () => {
    const session = sessionWith([skill()], {
      "chained-gh": manifestWith({ prompt: ["pr"] }),
    });
    notePrompt(session, "a pr please");
    expect(session.settled.has("chained-gh")).toBe(true);
    // Force a fresh view: known cleared, settled retained.
    session.known.clear();
    expect(
      setSkills(session, [skill()], {
        manifests: { "chained-gh": manifestWith({ prompt: ["pr"] }) },
      }),
    ).toEqual([]);
    expect(session.pending.size).toBe(0);
  });
});

describe("notePrompt", () => {
  const manifests = {
    "chained-gh": manifestWith({ prompt: ["pr", "café merge"] }),
  };

  it("matches a standalone phrase with word boundaries", () => {
    const session = sessionWith([skill()], manifests);
    expect(names(notePrompt(session, "open a PR please"))).toEqual(["chained-gh"]);
    expect(session.settled.has("chained-gh")).toBe(true);
  });

  it("never matches `pr` inside `chained-pr` or `prompt`", () => {
    const session = sessionWith([skill()], manifests);
    expect(notePrompt(session, "the chained-pr flow")).toEqual([]);
    expect(notePrompt(session, "a prompt appears")).toEqual([]);
    expect(session.pending.has("chained-gh")).toBe(true);
  });

  it("folds accents, case and whitespace on both sides", () => {
    const session = sessionWith([skill()], manifests);
    expect(names(notePrompt(session, "  CAFE\tMERGE  now"))).toEqual(["chained-gh"]);
  });

  it("settles at most once per session", () => {
    const session = sessionWith([skill()], manifests);
    notePrompt(session, "pr");
    expect(notePrompt(session, "pr again")).toEqual([]);
    expect(session.pending.size).toBe(0);
  });
});

describe("bash matching", () => {
  const manifests = {
    "chained-gh": manifestWith({
      bash: [
        { when: "before", match: ["git push"] },
        { when: "after", match: ["npm test"] },
      ],
    }),
    other: manifestWith({
      bash: [
        { when: "before", match: ["git push"] },
        { when: "after", match: ["npm test"] },
      ],
    }),
  };
  const skills = [skill(), skill({ name: "other" })];

  it("before-phase settles every matching skill together", () => {
    const session = sessionWith(skills, manifests);
    const hit = noteBashCall(session, "GIT   PUSH origin main");
    expect(names(hit)).toEqual(["chained-gh", "other"]);
    expect(session.pending.size).toBe(0);
  });

  it("after-phase does not fire for before rules and settles all matches", () => {
    const session = sessionWith(skills, manifests);
    expect(noteBashCommand(session, "git push")).toEqual([]);
    expect(names(noteBashCommand(session, "npm test && npm run build"))).toEqual([
      "chained-gh",
      "other",
    ]);
  });

  it("bash is a literal substring of the folded whole command", () => {
    const session = sessionWith(skills, manifests);
    expect(noteBashCall(session, "git p")).toEqual([]);
    expect(names(noteBashCall(session, "echo git push"))).toEqual(["chained-gh", "other"]);
  });
});

describe("globMatches", () => {
  it("supports **, * and ? with star not crossing /", () => {
    expect(globMatches("**/*.md", "/a/b/c.md")).toBe(true);
    expect(globMatches("**/*.md", "c.md")).toBe(true);
    expect(globMatches("*.md", "a/b.md")).toBe(false);
    expect(globMatches("src/*.ts", "src/a.ts")).toBe(true);
    expect(globMatches("src/?a.ts", "src/ba.ts")).toBe(true);
    expect(globMatches("src/?a.ts", "src/b/ba.ts")).toBe(false);
    expect(globMatches("a**b", "a/x/yb")).toBe(true);
    expect(globMatches("literal.txt", "literal.txt")).toBe(true);
    expect(globMatches("literal.txt", "literalXtxt")).toBe(false);
  });
});

describe("path tool matching", () => {
  const cwd = "/repo";
  const manifests = {
    "chained-gh": manifestWith({
      read: [
        { when: "before", match: ["src/secret-?.ts"] },
        { when: "after", match: ["**/*.gen.ts"] },
      ],
    }),
    other: manifestWith({
      read: [{ when: "before", match: ["/repo/src/**"] }],
    }),
  };
  const skills = [skill(), skill({ name: "other" })];

  it("matches the cwd-relative path before and settles every matching skill", () => {
    const session = sessionWith(skills, manifests);
    expect(names(noteToolCall(session, "read", "src/secret-1.ts", cwd))).toEqual([
      "chained-gh",
      "other",
    ]);
    expect(session.pending.size).toBe(0);
  });

  it("matches absolute-path suffixes at / boundaries", () => {
    const session = sessionWith([skill()], {
      "chained-gh": manifestWith({
        read: [{ when: "before", match: ["/src/*.ts"] }],
      }),
    });
    expect(names(noteToolCall(session, "read", "/repo/src/a.ts", cwd))).toEqual(["chained-gh"]);
    const session2 = sessionWith([skill()], {
      "chained-gh": manifestWith({
        read: [{ when: "before", match: ["/src/*.ts"] }],
      }),
    });
    expect(noteToolCall(session2, "read", "/repo/other/a.ts", cwd)).toEqual([]);
  });

  it("after-phase path rules settle on tool result, not on call", () => {
    const session = sessionWith([skill()], manifests);
    expect(noteToolCall(session, "read", "src/x.gen.ts", cwd)).toEqual([]);
    expect(names(noteToolResult(session, "read", "src/x.gen.ts", cwd))).toEqual(["chained-gh"]);
  });

  it("ignores non-path tools and wrong tool kinds", () => {
    const session = sessionWith(skills, manifests);
    expect(noteToolCall(session, "bash", "src/secret-1.ts", cwd)).toEqual([]);
    expect(noteToolCall(session, "write", "src/secret-1.ts", cwd)).toEqual([]);
  });
});

describe("index-time reuse (S12)", () => {
  it("bash and prompt matchers use the folded fragments from index time, without refolding", () => {
    const session = sessionWith([skill()], {
      "chained-gh": manifestWith({
        bash: [{ when: "before", match: ["git push"] }],
        prompt: ["café merge"],
      }),
    });
    const entry = session.pending.get("chained-gh");
    if (!entry) throw new Error("expected pending entry");
    // Unfolded values placed after indexing are matched as-is: the matchers reuse the
    // index-time folded fragments instead of folding again at match time.
    entry.bash[0]!.fragments[0] = "GIT PUSH";
    entry.prompt[0] = "CAFÉ MERGE";
    expect(noteBashCall(session, "git push origin main")).toEqual([]);
    expect(notePrompt(session, "cafe merge now")).toEqual([]);
    expect(session.pending.has("chained-gh")).toBe(true);
  });

  it("path matchers use glob tokens pre-tokenized at index time", () => {
    const session = sessionWith([skill()], {
      "chained-gh": manifestWith({
        read: [{ when: "before", match: ["src/original-?.ts"] }],
      }),
    });
    const entry = session.pending.get("chained-gh");
    if (!entry) throw new Error("expected pending entry");
    entry.read[0]!.fragments[0] = "src/changed-?.ts";
    // The originally tokenized pattern still governs...
    expect(names(noteToolCall(session, "read", "src/original-1.ts", "/repo"))).toEqual([
      "chained-gh",
    ]);
  });

  it("path matchers do not re-tokenize a mutated fragment", () => {
    const session = sessionWith([skill()], {
      "chained-gh": manifestWith({
        read: [{ when: "before", match: ["src/original-?.ts"] }],
      }),
    });
    const entry = session.pending.get("chained-gh");
    if (!entry) throw new Error("expected pending entry");
    entry.read[0]!.fragments[0] = "src/changed-?.ts";
    expect(noteToolCall(session, "read", "src/changed-1.ts", "/repo")).toEqual([]);
    expect(session.pending.has("chained-gh")).toBe(true);
  });
});

describe("noteSkillRead and noteUserInput settlement", () => {
  const manifests = { "chained-gh": manifestWith({ prompt: ["pr"] }) };

  it("settles when the SKILL.md is read (relative resolved against cwd)", () => {
    const session = sessionWith([skill({ filePath: "/skills/chained-gh/SKILL.md" })], manifests);
    const result = noteSkillRead(session, "chained-gh/SKILL.md", "/skills");
    expect(result.read).toBe(true);
    expect(names(result.skills)).toEqual(["chained-gh"]);
    expect(notePrompt(session, "pr")).toEqual([]);
  });

  it("expands a leading ~ and reports misses", () => {
    const home = tempDir();
    vi.stubEnv("HOME", home);
    const session = sessionWith(
      [skill({ name: "h", filePath: "SKILL.md", baseDir: path.join(home, "sk") })],
      { h: manifestWith({ prompt: ["pr"] }) },
    );
    expect(noteSkillRead(session, "~/elsewhere.md")).toEqual({ read: false, skills: [] });
    expect(noteSkillRead(session, "~/sk/SKILL.md").read).toBe(true);
  });

  it("settles on an explicit /skill:<name> invocation, without matching longer names", () => {
    const session = sessionWith([skill()], manifests);
    expect(noteUserInput(session, "/skill:chained-gh-extra do it")).toEqual([]);
    expect(names(noteUserInput(session, "please /skill:chained-gh now"))).toEqual(["chained-gh"]);
    expect(session.settled.has("chained-gh")).toBe(true);
    expect(notePrompt(session, "pr")).toEqual([]);
  });
});

describe("noteReadFirstCall", () => {
  it("carries raw readFirst tool names on the index and returns pending skills without settling", () => {
    const manifests = { "chained-gh": manifestWith({ readFirst: ["comments_audit"] }) };
    const [entry] = buildTriggerIndex([skill()], { manifests });
    expect(entry?.readFirst).toEqual(["comments_audit"]);
    const session = sessionWith([skill()], manifests);
    expect(session.pending.has("chained-gh")).toBe(true);
    expect(names(noteReadFirstCall(session, "comments_audit"))).toEqual(["chained-gh"]);
    // Not settled: a second matching call is reported again.
    expect(names(noteReadFirstCall(session, "comments_audit"))).toEqual(["chained-gh"]);
    expect(session.pending.has("chained-gh")).toBe(true);
    expect(session.settled.has("chained-gh")).toBe(false);
  });

  it("matches only the exact tool name and stops applying after the SKILL.md is read", () => {
    const manifests = { "chained-gh": manifestWith({ readFirst: ["comments_audit"] }) };
    const session = sessionWith([skill()], manifests);
    expect(noteReadFirstCall(session, "Comments_Audit")).toEqual([]);
    expect(noteReadFirstCall(session, "comments_audit ")).toEqual([]);
    expect(noteReadFirstCall(session, "bash")).toEqual([]);
    expect(noteSkillRead(session, "/skills/chained-gh/SKILL.md").read).toBe(true);
    expect(noteReadFirstCall(session, "comments_audit")).toEqual([]);
  });
});

describe("reminderText", () => {
  it("renders the exact one-skill and several-skill sentences", () => {
    expect(reminderText([{ name: "a", path: "/a/SKILL.md" }])).toBe(
      "Read and follow the skill `a`: `/a/SKILL.md`",
    );
    expect(
      reminderText([
        { name: "a", path: "/a/SKILL.md" },
        { name: "b", path: "/b/SKILL.md" },
      ]),
    ).toBe("Read and follow the skills `a`, `b`: `/a/SKILL.md`, `/b/SKILL.md`");
    expect(reminderText([])).toBe("");
  });

  it("prefers absPath from indexed entries", () => {
    const [entry] = buildTriggerIndex([skill()], { manifests: {} });
    expect(reminderText([entry as NonNullable<typeof entry>])).toBe(
      "Read and follow the skill `chained-gh`: `/skills/chained-gh/SKILL.md`",
    );
  });
});

describe("never throws on malformed session inputs", () => {
  it("tolerates garbage", () => {
    const session = createTriggerSession();
    expect(() => setSkills(session, null as never, { manifests: {} })).not.toThrow();
    expect(() => notePrompt(session, null as never)).not.toThrow();
    expect(() => noteBashCall(session, undefined as never)).not.toThrow();
    expect(() => noteToolCall(session, "read", null as never, "")).not.toThrow();
    expect(() => noteSkillRead(session, null as never)).not.toThrow();
    expect(() => buildTriggerIndex(null as never)).not.toThrow();
  });
});

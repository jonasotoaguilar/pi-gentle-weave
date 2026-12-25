import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectAuditFiles,
  gitMetadata,
  runFilesystemCommentAudit,
  writeAuditReport,
} from "../../../lib/content-quality/audit-fs.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";
import { commitAll, git, makeRepo } from "../git/helpers.ts";

const profile = resolveProfile({ ...defaultContentQualityConfig, enabled: true });
let roots: string[] = [];

beforeEach(() => {
  roots = [];
});

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

async function repoWithFile() {
  const fixture = await makeRepo();
  roots.push(fixture.root);
  writeFileSync(join(fixture.repo, "src.ts"), "// TODO: loose marker\nexport const value = 1;\n");
  mkdirSync(join(fixture.repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(fixture.repo, "node_modules", "pkg", "bad.ts"), "// TODO: vendored\n");
  const sha = await commitAll(fixture.repo, "base");
  return { ...fixture, sha };
}

describe("gitMetadata", () => {
  it("reports commit, branch and dirty state from a real repo", async () => {
    const { repo, sha } = await repoWithFile();
    const clean = gitMetadata(repo);
    expect(clean.commit).toBe(sha);
    expect(clean.branch).toBe("main");
    expect(clean.dirty).toBe(false);
    writeFileSync(join(repo, "src.ts"), "// TODO: changed\nexport const value = 2;\n");
    expect(gitMetadata(repo).dirty).toBe(true);
  });

  it("fails open when the sync git helper rejects (non-zero git exit)", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "pi-ws-audit-fakegit-"));
    roots.push(dir);
    const bin = mkdtempSync(join(dir, "bin-"));
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(bin, "git"), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    try {
      expect(gitMetadata(dir)).toEqual({ commit: "unknown", branch: "unknown", dirty: false });
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it("fails open to unknown/clean outside a git repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ws-audit-nogit-"));
    roots.push(dir);
    expect(gitMetadata(dir)).toEqual({ commit: "unknown", branch: "unknown", dirty: false });
  });
});

describe("collectAuditFiles", () => {
  it("walks deterministically, skips heavy dirs and escaping symlinks, honours the path filter", async () => {
    const { repo, root } = await repoWithFile();
    const outside = join(root, "outside.ts");
    writeFileSync(outside, "// TODO: outside\n");
    symlinkSync(outside, join(repo, "link-escape.ts"));
    const outsideDir = join(root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "x.ts"), "export const x = 1;\n");
    symlinkSync(outsideDir, join(repo, "link-dir"), "dir");
    mkdirSync(join(repo, "sub"), { recursive: true });
    writeFileSync(join(repo, "sub", "deep.ts"), "export const deep = 1;\n");

    const files = collectAuditFiles(repo);
    expect(files).toContain("src.ts");
    expect(files).toContain("sub/deep.ts");
    expect(files).not.toContain("link-escape.ts");
    expect(files.some((file) => file.startsWith("link-dir"))).toBe(false);
    expect(files.some((file) => file.startsWith("node_modules"))).toBe(false);
    expect([...files].sort()).toEqual(files);

    expect(collectAuditFiles(repo, "sub")).toEqual(["sub/deep.ts"]);
    expect(() => collectAuditFiles(repo, "../outside.ts")).toThrow(/escape|outside|inside/i);
  });
});

describe("collectAuditFiles gitignore", () => {
  it("skips ignored files and directories while keeping tracked files that match the ignore rules", async () => {
    const fixture = await makeRepo();
    roots.push(fixture.root);
    writeFileSync(join(fixture.repo, ".gitignore"), "ignored.ts\nignored-dir/\n");
    writeFileSync(join(fixture.repo, "src.ts"), "export const x = 1;\n");
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const y = 2;\n");
    await commitAll(fixture.repo, "base");
    writeFileSync(join(fixture.repo, ".gitignore"), "ignored.ts\nignored-dir/\ntracked.ts\n");
    await commitAll(fixture.repo, "ignore rules");
    writeFileSync(join(fixture.repo, "ignored.ts"), "// TODO: ignored\n");
    mkdirSync(join(fixture.repo, "ignored-dir"), { recursive: true });
    writeFileSync(join(fixture.repo, "ignored-dir", "bad.ts"), "// TODO: ignored\n");
    const files = collectAuditFiles(fixture.repo);
    expect(files).toContain("src.ts");
    expect(files).toContain("tracked.ts");
    expect(files).not.toContain("ignored.ts");
    expect(files.some((file) => file.startsWith("ignored-dir/"))).toBe(false);
    expect(collectAuditFiles(fixture.repo, "ignored.ts")).toEqual([]);
  });

  it("the repo audit leaves gitignored files out of the findings", async () => {
    const fixture = await makeRepo();
    roots.push(fixture.root);
    writeFileSync(join(fixture.repo, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(fixture.repo, "src.ts"), "// TODO: real marker\nexport const x = 1;\n");
    writeFileSync(
      join(fixture.repo, "ignored.ts"),
      "// TODO: ignored marker\nexport const y = 2;\n",
    );
    await commitAll(fixture.repo, "base");
    const run = runFilesystemCommentAudit({ root: fixture.repo, profile });
    expect(run.result.findings.some((finding) => finding.file === "ignored.ts")).toBe(false);
    expect(run.result.findings.some((finding) => finding.file === "src.ts")).toBe(true);
  });
});

describe("writeAuditReport and runFilesystemCommentAudit", () => {
  it("writes the default report inside the root and returns its relative path", async () => {
    const { repo } = await repoWithFile();
    const run = runFilesystemCommentAudit({
      root: repo,
      profile,
      now: "2026-12-20T12:00:00.000Z",
    });
    expect(run.reportPath).toBe(".pi/comments/audit.md");
    expect(existsSync(join(repo, ".pi", "comments", "audit.md"))).toBe(true);
    const text = readFileSync(join(repo, ".pi", "comments", "audit.md"), "utf8");
    expect(text).toContain("2026-12-20T12:00:00.000Z");
    expect(run.result.filesScanned).toBeGreaterThanOrEqual(1);
    expect(run.summary.reportPath).toBe(run.reportPath);
  });

  it("rejects an out path that escapes the root", async () => {
    const { repo } = await repoWithFile();
    expect(() => writeAuditReport(repo, "../evil.md", "# hi\n")).toThrow(/escape|outside|inside/i);
    expect(() => runFilesystemCommentAudit({ root: repo, profile, out: "../evil.md" })).toThrow(
      /escape|outside|inside/i,
    );
    expect(existsSync(join(repo, "..", "evil.md"))).toBe(false);
  });

  it("writes the report through an exclusive random temp file instead of a predictable name", async () => {
    if (process.platform === "win32") return;
    const { repo } = await repoWithFile();
    mkdirSync(join(repo, ".pi", "comments"), { recursive: true });
    const victim = join(repo, "..", "victim.md");
    writeFileSync(victim, "original\n");
    symlinkSync(victim, join(repo, ".pi", "comments", `.audit-${process.pid}.tmp`));
    const written = writeAuditReport(repo, ".pi/comments/audit.md", "# report\n");
    expect(written).toBe(".pi/comments/audit.md");
    expect(readFileSync(victim, "utf8")).toBe("original\n");
    expect(readFileSync(join(repo, ".pi", "comments", "audit.md"), "utf8")).toBe("# report\n");
  });

  it("with base audits only changed plus untracked files and parses hunks", async () => {
    const fixture = await makeRepo();
    roots.push(fixture.root);
    const { repo } = fixture;
    const docOld = [
      "/**",
      " * Fetches a user by identifier because callers need the account record.",
      " */",
      "export function fetchUser(id: string) {",
      "  return lookupById(id);",
      "}",
      "",
    ].join("\n");
    writeFileSync(join(repo, "src.ts"), docOld);
    writeFileSync(join(repo, "unchanged.ts"), "// TODO: unchanged marker\nexport const u = 1;\n");
    const sha = await commitAll(repo, "base");
    writeFileSync(join(repo, "src.ts"), docOld.replace("lookupById", "lookupBySlug"));
    writeFileSync(join(repo, "new.ts"), "// TODO: untracked marker\nexport const fresh = 1;\n");
    const run = runFilesystemCommentAudit({ root: repo, profile, base: sha });
    expect(run.result.metadata.base).toBe(sha);
    const scanned = run.result.densities.map((entry) => entry.file);
    expect(scanned).toEqual(["new.ts", "src.ts"]);
    expect(run.result.notEvaluatedRuleIds).toEqual([]);
    expect(run.result.evaluatedRuleIds).toContain("CQ-DST-001");
    // Hunk parsing: oldText still carries lookupById, newText carries lookupBySlug,
    // so the unchanged docstring is flagged against the renamed callee.
    const dst = run.result.findings.find((finding) => finding.ruleId === "CQ-DST-001");
    expect(dst?.file).toBe("src.ts");
    expect(dst?.evidence).toContain("lookupBySlug");
    expect(dst?.evidence).toContain("lookupById");
    expect(run.result.findings.some((finding) => finding.file === "new.ts")).toBe(true);
    expect(run.result.findings.some((finding) => finding.file === "unchanged.ts")).toBe(false);
    const report = readFileSync(join(repo, run.reportPath), "utf8");
    expect(report).toContain(`Base: ${sha}`);
  });

  it("rejects invalid base refs without writing a report", async () => {
    const { repo } = await repoWithFile();
    for (const base of ["", "-evil", "bad ref", "no-such-ref-xyz-123"]) {
      expect(() => runFilesystemCommentAudit({ root: repo, profile, base })).toThrow(/base/i);
    }
    expect(existsSync(join(repo, ".pi", "comments", "audit.md"))).toBe(false);
  });

  it("keeps the git sha from the fixture repo in the metadata", async () => {
    const { repo, sha } = await repoWithFile();
    const meta = await git(repo, ["rev-parse", "HEAD"]);
    expect(meta.trim()).toBe(sha);
    const run = runFilesystemCommentAudit({ root: repo, profile });
    expect(run.result.metadata.commit).toBe(sha);
  });
});

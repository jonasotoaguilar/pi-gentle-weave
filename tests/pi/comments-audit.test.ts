import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { commitAll } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let previousChildEnv: string | undefined;

const BAD_CONTENT = "// const retryCount = 3;\nexport const total = retryCount;\n";

beforeAll(() => {
  previousChildEnv = process.env.GENTLE_PI_AGENTS_CHILD;
  delete process.env.GENTLE_PI_AGENTS_CHILD;
});

afterAll(() => {
  if (previousChildEnv === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
  else process.env.GENTLE_PI_AGENTS_CHILD = previousChildEnv;
});

beforeEach(async () => {
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  fixture = await setupLifecycle();
  writeFileSync(join(fixture.repo, "src.ts"), BAD_CONTENT);
});

afterEach(async () => {
  delete process.env.GENTLE_PI_AGENTS_CHILD;
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

async function startSession(settings: unknown = {}): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
}

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) =>
      typeof item === "object" && item !== null && "text" in item
        ? String((item as { text: unknown }).text)
        : "",
    )
    .join("");
}

describe("comments_audit tool", () => {
  it("registers comments_audit as a codemode tool with path/out schema", async () => {
    const { pi } = await startSession();
    const tool = pi.tools.get("comments_audit");
    expect(tool).toBeDefined();
    expect(tool?.exposure).toBe("codemode");
    expect(pi.activeTools.has("comments_audit")).toBe(false);
    const schema = tool?.parameters as {
      type?: string;
      properties?: Record<string, { type?: string }>;
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["base", "out", "path"]);
    expect(schema.properties?.path?.type).toBe("string");
    expect(schema.properties?.out?.type).toBe("string");
    expect(schema.properties?.base?.type).toBe("string");
    expect(tool?.promptSnippet).toContain("comments_audit");
    expect((tool?.promptGuidelines ?? []).join("\n")).toContain("tools.comments_audit");
  });

  it("writes .pi/comments/audit.md and returns only a short summary", async () => {
    const { pi, ctx } = await startSession();
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    const result = await tool.execute("call-1", {}, undefined, undefined, ctx);
    const reportPath = join(fixture.repo, ".pi", "comments", "audit.md");
    expect(existsSync(reportPath)).toBe(true);
    const report = readFileSync(reportPath, "utf8");
    expect(report).toContain("Files scanned:");
    const text = textOf(result);
    expect(text.split("\n").length).toBeLessThanOrEqual(15);
    expect(text).toContain(".pi/comments/audit.md");
    expect(text).toContain("error");
    expect(text).not.toContain("Commented-out code");
    expect(text).toMatch(/CQ-COM-008|hunk-only|edit-time/i);
    const details = result.details as { reportPath?: string; totals?: unknown };
    expect(details.reportPath).toBe(".pi/comments/audit.md");
    expect(details.totals).toBeDefined();
  });

  it("runs and writes its report with the default-off config (audit is not gated by enabled)", async () => {
    const { pi, ctx } = await startSession({
      piWorkspaces: { contentQuality: { enabled: false } },
    });
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    const result = await tool.execute("call-1", {}, undefined, undefined, ctx);
    const text = textOf(result);
    expect(text).not.toMatch(/disabled/i);
    expect(text.split("\n").length).toBeLessThanOrEqual(15);
    expect(text).toContain(".pi/comments/audit.md");
    expect(existsSync(join(fixture.repo, ".pi", "comments", "audit.md"))).toBe(true);
  });

  it("does not write a report when the package master switch is off", async () => {
    const { pi, ctx } = await startSession({ piWorkspaces: { enabled: false } });
    const tool = pi.tools.get("comments_audit");
    if (!tool) throw new Error("comments_audit is not registered");
    const result = await tool.execute("package-off", {}, undefined, undefined, ctx);
    expect(result.details).toEqual({ ok: false, disabled: true });
    expect(textOf(result)).toBe(
      "comments_audit: content quality is disabled; no audit was run and no report was written.",
    );
    expect(existsSync(join(fixture.repo, ".pi", "comments", "audit.md"))).toBe(false);
  });

  it("also runs with completely default settings", async () => {
    const { pi, ctx } = await startSession({});
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    const result = await tool.execute("call-1", {}, undefined, undefined, ctx);
    expect(textOf(result)).toContain(".pi/comments/audit.md");
    expect(existsSync(join(fixture.repo, ".pi", "comments", "audit.md"))).toBe(true);
  });

  it("returns an error summary for an escaping out path without writing or throwing", async () => {
    const { pi, ctx } = await startSession();
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    const result = await tool.execute(
      "call-1",
      { out: "../evil-audit.md" },
      undefined,
      undefined,
      ctx,
    );
    const text = textOf(result);
    expect(text).toMatch(/error|failed|escape|outside|inside/i);
    expect(existsSync(join(fixture.root, "evil-audit.md"))).toBe(false);
    expect(existsSync(join(fixture.repo, ".pi", "comments", "audit.md"))).toBe(false);
  });

  it("returns a short error and writes no report for an invalid base", async () => {
    const { pi, ctx } = await startSession();
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    const result = await tool.execute(
      "call-1",
      { base: "no-such-ref-xyz-123" },
      undefined,
      undefined,
      ctx,
    );
    expect(result.details).toEqual({ ok: false });
    const text = textOf(result);
    expect(text.split("\n").length).toBeLessThanOrEqual(3);
    expect(text).toMatch(/base|failed/i);
    expect(existsSync(join(fixture.repo, ".pi", "comments", "audit.md"))).toBe(false);
  });

  it("with base audits only changed and untracked files and evaluates hunk rules", async () => {
    writeFileSync(
      join(fixture.repo, "unchanged.ts"),
      "// TODO: unchanged marker\nexport const u = 1;\n",
    );
    const baseSha = await commitAll(fixture.repo, "base");
    writeFileSync(
      join(fixture.repo, "src.ts"),
      "// const retryCount = 4;\nexport const total = retryCount + 4;\n",
    );
    writeFileSync(
      join(fixture.repo, "untracked.ts"),
      "// const freshRetry = 4;\nexport const freshTotal = freshRetry;\n",
    );
    const { pi, ctx } = await startSession();
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    const result = await tool.execute("call-1", { base: baseSha }, undefined, undefined, ctx);
    const details = result.details as { ok?: boolean; filesScanned?: number };
    expect(details.ok).toBe(true);
    expect(details.filesScanned).toBe(2);
    const text = textOf(result);
    expect(text).toContain(baseSha);
    expect(text).toMatch(/diff/i);
    expect(text).not.toContain("were not evaluated");
    const report = readFileSync(join(fixture.repo, ".pi", "comments", "audit.md"), "utf8");
    expect(report).toContain(`Base: ${baseSha}`);
    expect(report).toContain("src.ts");
    expect(report).toContain("untracked.ts");
    expect(report).not.toContain("unchanged.ts");
    expect(report).toContain("CQ-COM-008");
    expect(report).toContain("CQ-DST-001");
    expect(report).toMatch(/Rules evaluated:.*CQ-COM-008/);
  });

  it("never throws on malformed params", async () => {
    const { pi, ctx } = await startSession();
    const tool = pi.tools.get("comments_audit");
    if (tool === undefined) throw new Error("comments_audit is not registered");
    await expect(
      tool.execute("call-1", { path: 42 }, undefined, undefined, ctx),
    ).resolves.toBeDefined();
    await expect(tool.execute("call-1", null, undefined, undefined, ctx)).resolves.toBeDefined();
  });
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import prPublishExtension, {
  PR_PUBLISH_TOOL,
  prPublishToolDefinition,
} from "../../extensions/chained-pr.ts";
import type { PiContext, PiToolDefinition, PiToolExecutionResult } from "../../lib/api.ts";
import {
  resetGhStackProbeForTests,
  setGhStackProbeForTests,
} from "../../lib/chained-pr/gh-stack.ts";
import { setPrStrategyMode } from "../../lib/chained-pr/pr-strategy-mode.ts";
import {
  cleanupTempDirs,
  FakeGhRunner,
  git,
  makeRepo,
  makeSourceBranch,
  writeRepoTemplate,
} from "../core/chained-pr/helpers.ts";

let previousGlobalFile: string | undefined;
let globalDir: string;

beforeEach(() => {
  // Deterministic availability: unit tests never spawn a real `gh`.
  setGhStackProbeForTests(() => true);
  // Keep the user-wide pr-strategy default out of the way of every repo fixture.
  previousGlobalFile = process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  globalDir = mkdtempSync(join(tmpdir(), "chained-pr-tool-global-"));
  process.env.PI_WORKSPACES_PR_STRATEGY_FILE = join(globalDir, "global.json");
});

afterEach(() => {
  cleanupTempDirs();
  resetGhStackProbeForTests();
  rmSync(globalDir, { recursive: true, force: true });
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  else process.env.PI_WORKSPACES_PR_STRATEGY_FILE = previousGlobalFile;
});

function context(cwd: string): PiContext {
  return { cwd, hasUI: false, ui: {} as never, sessionManager: {} as never };
}

function execute(
  definition: PiToolDefinition,
  params: unknown,
  cwd: string,
): Promise<PiToolExecutionResult> {
  return definition.execute("call-1", params, undefined, undefined, context(cwd));
}

/** Three commits, 600 authored lines: a chain candidate the S11 mode gate accepts. */
function candidateCommits(): Parameters<typeof makeSourceBranch>[1]["commits"] {
  const body = (label: string) =>
    `What and why:\n${label}.\n\nHow it was tested:\nRan ${label} tests.\n\nRisk: medium`;
  return [
    ["a.txt", "feat: add a", "a\n".repeat(200), body("Add a")],
    ["b.txt", "fix: fix b", "b\n".repeat(200), body("Fix b")],
    ["c.txt", "feat: add c", "c\n".repeat(200), body("Add c")],
  ];
}

function textOf(result: PiToolExecutionResult): string {
  return result.content
    .map((item) =>
      typeof item === "object" && item !== null && "text" in item
        ? String((item as { text: unknown }).text)
        : "",
    )
    .join("");
}

describe("pr_publish commit description guard", () => {
  type ToolCallHandler = (
    event: unknown,
    ctx: unknown,
  ) =>
    | { block?: boolean; reason?: string }
    | undefined
    | Promise<{ block?: boolean; reason?: string } | undefined>;

  function hostWithGuard() {
    const handlers: ToolCallHandler[] = [];
    const registered: PiToolDefinition[] = [];
    prPublishExtension({
      registerTool: (definition: PiToolDefinition) => registered.push(definition),
      on: (event: string, handler: ToolCallHandler) => {
        if (event === "tool_call") handlers.push(handler);
      },
    } as never);
    return { handlers, registered };
  }

  const VALID =
    "git commit -m 'feat: x\n\nWhat and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: medium'";

  it("registers an always-active tool_call guard that blocks an invalid commit command", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    expect(handlers).toHaveLength(1);
    const handler = handlers[0] as ToolCallHandler;
    const blocked = await handler(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "1",
        input: { command: "git commit -m 'feat: x'" },
      },
      { cwd: repo.dir },
    );
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toMatch(/What and why/);
    expect(blocked?.reason).toMatch(/How it was tested/);
  });

  it("allows a valid commit command and ignores non-bash and non-commit calls", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    expect(
      await handler(
        { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command: VALID } },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
    expect(
      await handler(
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "1",
          input: { command: "git status --short" },
        },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
    expect(
      await handler(
        {
          type: "tool_call",
          toolName: "read",
          toolCallId: "1",
          input: { command: "git commit -m x" },
        },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
  });

  it("stays silent and never throws for malformed events or hosts without on", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    expect(
      await handler(
        { type: "tool_call", toolName: "bash", toolCallId: "1", input: {} },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
    expect(
      await handler(
        { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command: 42 } },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
    expect(() => prPublishExtension({ registerTool: () => {} })).not.toThrow();
    expect(() => prPublishExtension({} as never)).not.toThrow();
  });

  it("allows gh pr create with a conventional title via --title/-t (S3)", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    for (const command of [
      "gh pr create --base main --title 'feat(core): add core'",
      'gh pr create --title="fix: correct bug"',
      "gh pr create -t 'docs(readme): update readme'",
      "gh pr create -t'feat!: breaking change'",
      "echo start && gh pr create --base main --title 'feat: add thing'",
      "echo 'gh pr create --title bad'",
    ]) {
      expect(
        await handler(
          { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command } },
          { cwd: repo.dir },
        ),
        command,
      ).toBeUndefined();
    }
  });

  it("blocks gh pr create with missing, --fill, or non-conventional title, orienting the format (S3)", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    for (const command of [
      "gh pr create --base main",
      "gh pr create --fill",
      "gh pr create --fill-first",
      "gh pr create --title 'add some thing'",
      "gh pr create --title 'Feat(Core): wrong case'",
      "gh pr create --title 'feat(core) missing colon'",
      "gh pr create --title",
    ]) {
      const blocked = await handler(
        { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command } },
        { cwd: repo.dir },
      );
      expect(blocked?.block, command).toBe(true);
      expect(blocked?.reason ?? "", command).toMatch(
        /type\(scope\): description or type: description/,
      );
      expect(blocked?.reason ?? "", command).toContain("build");
      expect(blocked?.reason ?? "", command).toContain("a-z0-9._-");
      expect(blocked?.reason ?? "", command).toContain("feat(core): add export");
    }
    const missing = await handler(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "1",
        input: { command: "gh pr create --fill" },
      },
      { cwd: repo.dir },
    );
    expect(missing?.reason).toMatch(/--fill/);
  });

  it("blocks every bad gh pr create in compound and nested commands, alongside commit violations", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    const compound = await handler(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "1",
        input: { command: "gh pr create --title 'bad title' ; gh pr create --fill" },
      },
      { cwd: repo.dir },
    );
    expect(compound?.block).toBe(true);
    expect(compound?.reason).toMatch(/invocation 1/);
    expect(compound?.reason).toMatch(/invocation 2/);
    const nested = await handler(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "1",
        input: { command: "bash -c 'gh pr create --title bad'" },
      },
      { cwd: repo.dir },
    );
    expect(nested?.block).toBe(true);
    const both = await handler(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "1",
        input: { command: "git commit -m 'x' && gh pr create --title 'bad'" },
      },
      { cwd: repo.dir },
    );
    expect(both?.block).toBe(true);
    expect(both?.reason).toMatch(/commit guard/);
    expect(both?.reason).toMatch(/gh pr create/);
  });

  it("guards gh pr create inside shell keywords and eval, rejects whitespace-only descriptions, and allows --help (S8)", async () => {
    const repo = makeRepo();
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    const blockedCases: Array<[string, boolean]> = [
      ["if true; then gh pr create --fill; fi", true],
      ["eval gh pr create --fill", true],
      ["gh pr create --title 'fix:  '", true],
      ["gh pr create --help", false],
    ];
    for (const [command, blocked] of blockedCases) {
      const result = await handler(
        { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command } },
        { cwd: repo.dir },
      );
      if (blocked) {
        expect(result?.block, command).toBe(true);
        expect(result?.reason ?? "", command).toContain("Title format:");
      } else {
        expect(result, command).toBeUndefined();
      }
    }
  });

  it("does not affect pr_publish tool publishing (S3)", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/guard-unaffected",
      commits: candidateCommits(),
    });
    const { handlers } = hostWithGuard();
    const handler = handlers[0] as ToolCallHandler;
    // Non-bash tool calls (the pr_publish tool itself) are never title-guarded.
    expect(
      await handler(
        {
          type: "tool_call",
          toolName: "pr_publish",
          toolCallId: "1",
          input: { branch: "feat/guard-unaffected" },
        },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(
      definition,
      { branch: "feat/guard-unaffected", strategy: "stacked-to-main", checks: [] },
      repo.dir,
    );
    expect((result.details as { ok: boolean }).ok).toBe(true);
  });

  it("registers pr_publish even when gh stack is unavailable but keeps the bash guard (S13)", async () => {
    const repo = makeRepo();
    const handlers: ToolCallHandler[] = [];
    const registered: PiToolDefinition[] = [];
    prPublishExtension(
      {
        registerTool: (definition: PiToolDefinition) => registered.push(definition),
        on: (event: string, handler: ToolCallHandler) => {
          if (event === "tool_call") handlers.push(handler);
        },
      } as never,
      { ghStackAvailable: false },
    );
    expect(registered.map((definition) => definition.name)).toEqual([PR_PUBLISH_TOOL]);
    expect(handlers).toHaveLength(1);
    const blocked = await (handlers[0] as ToolCallHandler)(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "1",
        input: { command: "git commit -m 'feat: x'" },
      },
      { cwd: repo.dir },
    );
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toMatch(/What and why/);
  });

  it("registers pr_publish when the probe reports gh stack unavailable (S13)", () => {
    setGhStackProbeForTests(() => false);
    const handlers: ToolCallHandler[] = [];
    const registered: PiToolDefinition[] = [];
    prPublishExtension({
      registerTool: (definition: PiToolDefinition) => registered.push(definition),
      on: (event: string, handler: ToolCallHandler) => {
        if (event === "tool_call") handlers.push(handler);
      },
    } as never);
    expect(registered.map((definition) => definition.name)).toEqual([PR_PUBLISH_TOOL]);
    expect(handlers).toHaveLength(1);
    expect(() => prPublishExtension(null, { ghStackAvailable: false })).not.toThrow();
    expect(() => prPublishExtension({}, { ghStackAvailable: false })).not.toThrow();
  });

  it("registers the guard even when the host provides on without registerTool", () => {
    const handlers: ToolCallHandler[] = [];
    prPublishExtension({
      on: (event: string, handler: ToolCallHandler) => {
        if (event === "tool_call") handlers.push(handler);
      },
    } as never);
    expect(handlers).toHaveLength(1);
  });

  it("warns once at session start when gh stack is unavailable, with the install command", () => {
    const sessionStarts: Array<(event: unknown, ctx: never) => void> = [];
    const registered: PiToolDefinition[] = [];
    prPublishExtension(
      {
        registerTool: (definition: PiToolDefinition) => registered.push(definition),
        on: (event: string, handler: (event: unknown, ctx: never) => void) => {
          if (event === "session_start") sessionStarts.push(handler);
        },
      } as never,
      { ghStackAvailable: false },
    );
    expect(registered.map((definition) => definition.name)).toEqual([PR_PUBLISH_TOOL]);
    expect(sessionStarts).toHaveLength(1);
    const notices: Array<{ message: string; kind: string | undefined }> = [];
    const fireSessionStart = (reason: string) => {
      (sessionStarts[0] as (event: unknown, ctx: unknown) => void)(
        { type: "session_start", reason },
        {
          ui: {
            notify: (message: string, kind?: string) => notices.push({ message, kind }),
          },
        },
      );
    };
    fireSessionStart("startup");
    fireSessionStart("new");
    fireSessionStart("resume");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("warning");
    expect(notices[0]?.message).toMatch(/gh stack was not detected/);
    expect(notices[0]?.message).toMatch(/publish chains with plain gh/);
    expect(notices[0]?.message).not.toMatch(/needs? it|is unavailable/i);
    expect(notices[0]?.message).not.toMatch(/skill.*not loaded/i);
    expect(notices[0]?.message).toContain("gh extension install github/gh-stack");
  });

  it("registers the reminder and reset hooks even when gh stack is available", () => {
    const events: string[] = [];
    prPublishExtension(
      {
        registerTool: () => {},
        on: (event: string) => {
          events.push(event);
        },
      } as never,
      { ghStackAvailable: true },
    );
    expect(events).toContain("tool_call");
    expect(events).toContain("context_with_system");
    expect(events).toContain("turn_end");
    expect(events).toContain("session_start");
  });
});

describe("pr_publish tool extension", () => {
  it("registers pr_publish with the documented JSON Schema", () => {
    const registered: PiToolDefinition[] = [];
    prPublishExtension({ registerTool: (definition) => registered.push(definition) });
    expect(registered.map((definition) => definition.name)).toEqual([PR_PUBLISH_TOOL]);
    const definition = registered[0] as PiToolDefinition;
    const schema = definition.parameters as {
      additionalProperties: boolean;
      properties: Record<string, { enum?: string[]; type?: string }>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual([
      "base",
      "body",
      "branch",
      "checks",
      "issue",
      "strategy",
      "workspace",
    ]);
    const workspaceSchema = (
      schema.properties as Record<string, { type?: string; description?: string }>
    ).workspace;
    expect(workspaceSchema?.type).toBe("string");
    expect(workspaceSchema?.description).toMatch(/worktree where the branch lives/);
    expect(workspaceSchema?.description).toMatch(/omit only when working in the primary checkout/);
    const bodySchema = (
      schema.properties as Record<
        string,
        { type?: string; minItems?: number; maxItems?: number; items?: { type?: string } }
      >
    ).body;
    expect(bodySchema?.type).toBe("array");
    expect(bodySchema?.minItems).toBe(2);
    expect(bodySchema?.maxItems).toBe(2);
    expect(bodySchema?.items?.type).toBe("string");
    const checksSchema = (
      schema.properties as Record<
        string,
        {
          type?: string;
          items?: {
            type?: string;
            additionalProperties?: boolean;
            required?: string[];
            properties?: Record<string, { type?: string }>;
          };
        }
      >
    ).checks;
    expect(checksSchema?.type).toBe("array");
    expect(checksSchema?.items?.type).toBe("object");
    expect(checksSchema?.items?.additionalProperties).toBe(false);
    expect(checksSchema?.items?.required).toEqual(["item"]);
    expect(checksSchema?.items?.properties?.item?.type).toBe("string");
    expect(checksSchema?.items?.properties?.note?.type).toBe("string");
    expect(schema.properties.strategy?.enum).toEqual([
      "stacked-to-main",
      "feature-branch-chain",
      "single-pr",
    ]);
    // S14: the tool only publishes; there is no refresh action.
    expect(schema.properties).not.toHaveProperty("action");
    expect(JSON.stringify(schema)).not.toContain("refresh");
    expect(definition.description).not.toContain("refresh");
    expect(definition.exposure).toBe("codemode");
    expect(definition.promptSnippet).toBe("Publish a PR or PR chain (pr_publish)");
    expect(definition.description).toContain("gh stack when it is installed");
    expect(definition.description).toContain("with plain gh otherwise");
    expect(definition.description).toContain("backend: gh stack or backend: gh");
    const guidelines = (definition.promptGuidelines ?? []).join("\n");
    expect(guidelines).toContain("tools.pr_publish");
    // S12 (round 6): the static surface carries NO mode text and no decision
    // rule — it only says the active mode decides and points to the skill.
    // The live `mode active: <mode>` line is the only mode text emitted.
    expect(guidelines).not.toContain("Ask the user for stacked-to-main vs feature-branch-chain");
    expect(guidelines).not.toContain("mode active:");
    expect(guidelines).toContain("pr-strategy skill");
    expect(definition.description).not.toContain("mode active:");
    expect(definition.description).toContain("pr-strategy skill");
    expect(definition.description).not.toContain("chain candidate asks the user");
    expect(definition.promptSnippet ?? "").not.toContain("mode active:");
    // A host without registerTool never breaks extension loading.
    expect(() => prPublishExtension(null)).not.toThrow();
    expect(() => prPublishExtension({})).not.toThrow();
  });

  it("build calls the chain orchestrator and returns a compact summary", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/tool-demo",
      commits: candidateCommits(),
    });
    const gh = new FakeGhRunner({
      labels: ["type:feature", "feature", "feat", "type:bug", "bug"],
    });
    const definition = prPublishToolDefinition({ runner: gh });
    const result = await execute(
      definition,
      { branch: "feat/tool-demo", strategy: "stacked-to-main", checks: [] },
      repo.dir,
    );
    const text = textOf(result);
    expect(text).toBe(
      [
        "ok publish stacked-to-main main=#103 (feat/add-c)",
        "backend: gh stack",
        "#101 feat/add-a feat: add a",
        "#102 fix/fix-b fix: fix b",
        "#103 feat/add-c feat: add c",
      ].join("\n"),
    );
    expect((result.details as { backend?: string }).backend).toBe("gh-stack");
    expect(text).not.toContain("skipped");
    expect(text).not.toContain("[type:feature]");
    expect(result.details).not.toHaveProperty("skippedLabels");
    for (const pr of (result.details as { prs: Record<string, unknown>[] }).prs) {
      expect(pr).not.toHaveProperty("label");
    }
    expect(text.split("\n").length).toBeLessThanOrEqual(12);
    // Compact: no PR bodies in the tool output.
    expect(text).not.toContain("## Chain Context");
    expect((result.details as { ok: boolean }).ok).toBe(true);
  });

  it("reports a failed chain as an ok:false outcome instead of throwing", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/disabled",
      commits: candidateCommits(),
    });
    const gh = new FakeGhRunner({ submitCode: 3 });
    const definition = prPublishToolDefinition({ runner: gh });
    const result = await execute(
      definition,
      { branch: "feat/disabled", strategy: "stacked-to-main", checks: [] },
      repo.dir,
    );
    const text = textOf(result);
    expect(text).toContain("failed publish stacked-to-main");
    expect(text).toContain("code=3");
    expect(text).toContain("backend: gh stack");
    expect((result.details as { ok: boolean }).ok).toBe(false);
  });

  it("validates fields before touching the repository", async () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    await expect(execute(definition, { action: "destroy" }, "/tmp")).rejects.toThrow(/action/);
    await expect(execute(definition, { action: "refresh" }, "/tmp")).rejects.toThrow(/action/);
    await expect(execute(definition, { branch: "feat/x" }, "/tmp")).rejects.toThrow(/strategy/);
    await expect(
      execute(definition, { branch: "feat/x", strategy: "stacked-to-main", issue: 0 }, "/tmp"),
    ).rejects.toThrow(/issue/);
    await expect(
      execute(definition, { branch: "feat/x", strategy: "nope" }, "/tmp"),
    ).rejects.toThrow(/strategy/);
  });

  it("validates the checks shape", async () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    await expect(
      execute(
        definition,
        { branch: "feat/x", strategy: "stacked-to-main", checks: "cargo fmt" },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
    await expect(
      execute(
        definition,
        { branch: "feat/x", strategy: "stacked-to-main", checks: [{ note: "x" }] },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
    await expect(
      execute(
        definition,
        { branch: "feat/x", strategy: "stacked-to-main", checks: [{ item: "  " }] },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
    await expect(
      execute(
        definition,
        { branch: "feat/x", strategy: "stacked-to-main", checks: [{ item: 3 }] },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
    await expect(
      execute(
        definition,
        {
          branch: "feat/x",
          strategy: "stacked-to-main",
          checks: [{ item: "cargo fmt", note: 3 }],
        },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
    await expect(
      execute(
        definition,
        {
          branch: "feat/x",
          strategy: "stacked-to-main",
          checks: [{ item: "cargo fmt", extra: true }],
        },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
    await expect(
      execute(
        definition,
        { branch: "feat/x", strategy: "stacked-to-main", checks: ["cargo fmt"] },
        "/tmp",
      ),
    ).rejects.toThrow(/checks/);
  });

  it("validates the body shape and accepts body on build", async () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    for (const bad of [["only one"], ["a", "b", "c"], ["a", "  "], ["a", 3], "nope"]) {
      await expect(
        execute(
          definition,
          { branch: "feat/x", strategy: "feature-branch-chain", body: bad },
          "/tmp",
        ),
      ).rejects.toThrow(/body must be exactly two non-empty strings \[whatAndWhy, tested\]/);
    }
  });

  it("passes body through build for feature-branch-chain onto the tracker only", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/tool-body",
      commits: candidateCommits(),
    });
    const gh = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: gh });
    const result = await execute(
      definition,
      {
        branch: "feat/tool-body",
        strategy: "feature-branch-chain",
        checks: [],
        body: ["Tool chain why.", "Tool chain tested."],
      },
      repo.dir,
    );
    expect((result.details as { ok: boolean }).ok).toBe(true);
    const tracker = gh.prByBranch.get("feat/tool-body-tracker");
    const trackerBody = gh.bodies.get(tracker?.number as number) ?? "";
    expect(trackerBody).toContain("## What and why\n\nTool chain why.");
    expect(trackerBody).toContain("## How it was tested\n\nTool chain tested.");
    expect(trackerBody).not.toContain("Ran Add a tests.");
    const layerBody = gh.bodies.get(102) ?? "";
    expect(layerBody).toContain("Ran Add a tests.");
    expect(layerBody).not.toContain("Tool chain why.");
  });

  it("the pr-strategy skill documents the mandatory chain body (S5)", () => {
    const skill = readFileSync(
      new URL("../../skills/pr-strategy/SKILL.md", import.meta.url),
      "utf8",
    );
    expect(skill).not.toContain("body?");
    expect(skill).toContain("`body`");
    expect(skill).toMatch(/mandatory for `feature-branch-chain`/);
    expect(skill).toContain("ignored by `stacked-to-main`");
  });

  it("fails build without checks when the repo template has checklist sections", async () => {
    const repo = makeRepo();
    writeRepoTemplate(repo.dir, "## Checklist\n\n- [ ] cargo fmt\n- [ ] cargo test\n");
    makeSourceBranch(repo.dir, {
      branch: "feat/tool-no-checks",
      commits: candidateCommits(),
    });
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(
      definition,
      { branch: "feat/tool-no-checks", strategy: "stacked-to-main" },
      repo.dir,
    );
    expect((result.details as { ok: boolean }).ok).toBe(false);
    expect(textOf(result)).toContain("checks");
    expect(textOf(result)).toMatch(/required|mandatory/i);
  });

  it("passes checks through build and marks them only on the main PR", async () => {
    const repo = makeRepo();
    writeRepoTemplate(repo.dir, "## Checklist\n\n- [ ] cargo fmt\n- [ ] cargo test\n");
    makeSourceBranch(repo.dir, {
      branch: "feat/tool-checks",
      commits: candidateCommits(),
    });
    const gh = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: gh });
    const result = await execute(
      definition,
      {
        branch: "feat/tool-checks",
        strategy: "stacked-to-main",
        checks: [{ item: "cargo fmt" }],
      },
      repo.dir,
    );
    expect((result.details as { ok: boolean }).ok).toBe(true);
    const prs = (result.details as { prs: { number: number }[] }).prs;
    const bodies = prs.map((p) => gh.bodies.get(p.number) ?? "");
    expect(bodies[0]).toContain("Add a.");
    expect(bodies[0]).not.toContain("- [x]");
    expect(bodies[2]).toContain("- [x] cargo fmt");
    expect(bodies[2]).toContain("- [ ] cargo test");
    expect(bodies[2]).toContain("Add c.");
  });

  it("is named pr_publish with strategy single-pr in its schema (S7/S8)", () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    expect(definition.name).toBe("pr_publish");
    const schema = definition.parameters as {
      properties: Record<string, { enum?: string[]; description?: string }>;
    };
    expect(schema.properties.strategy?.enum).toContain("single-pr");
    expect(schema.properties.body?.description).toMatch(/single-pr/);
    expect(schema.properties.body?.description).toMatch(/feature-branch-chain/);
    expect(schema.properties.body?.description).toMatch(/mandatory/i);
  });

  it("requires body for single-pr at the tool boundary", async () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    await expect(
      execute(definition, { branch: "feat/x", strategy: "single-pr" }, "/tmp"),
    ).rejects.toThrow(/body/);
  });

  it("requires body for feature-branch-chain at the tool boundary", async () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    await expect(
      execute(definition, { branch: "feat/x", strategy: "feature-branch-chain" }, "/tmp"),
    ).rejects.toThrow(/body is mandatory for feature-branch-chain/);
  });
});

describe("pr_publish workspace (S17)", () => {
  /** Primary checkout dirty on `main`; the candidate branch lives in a clean linked worktree. */
  function dirtyPrimaryWithWorktree() {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, { branch: "feat/tool-workspace", commits: candidateCommits() });
    git(repo.dir, "checkout", "main", "--quiet");
    writeFileSync(join(repo.dir, "README.md"), "dirty\n", "utf8");
    const wt = mkdtempSync(join(tmpdir(), "chained-pr-tool-wt-"));
    rmSync(wt, { recursive: true, force: true });
    git(repo.dir, "worktree", "add", wt, "feat/tool-workspace");
    return { dir: repo.dir, wt };
  }

  it("passes workspace through and runs candidacy and publishing from the worktree", async () => {
    const { dir, wt } = dirtyPrimaryWithWorktree();
    try {
      const fake = new FakeGhRunner();
      const definition = prPublishToolDefinition({ runner: fake });
      const result = await execute(
        definition,
        { branch: "feat/tool-workspace", strategy: "stacked-to-main", workspace: wt, checks: [] },
        dir,
      );
      expect((result.details as { ok: boolean }).ok).toBe(true);
      // Candidacy (rev-list/diff) ran against the workspace, not the session cwd.
      const candidacyCalls = fake.calls.filter(
        (c) => c.args[0] === "diff" || c.args[0] === "rev-list",
      );
      expect(candidacyCalls.length).toBeGreaterThan(0);
      expect(candidacyCalls.every((c) => c.cwd === wt)).toBe(true);
      expect(fake.callsWith(["stack", "init"])[0]?.cwd).toBe(wt);
      expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it("rejects a foreign workspace before any mutation", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, { branch: "feat/tool-ws-foreign", commits: candidateCommits() });
    const other = makeRepo();
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      execute(
        definition,
        { branch: "feat/tool-ws-foreign", strategy: "stacked-to-main", workspace: other.dir },
        repo.dir,
      ),
    ).rejects.toThrow(/workspace/);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.bodies.size).toBe(0);
  });
});

describe("pr_publish mode surface and enforcement (S11/S13)", () => {
  const BODY = "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: medium";

  function chainRepo() {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/modes",
      commits: [
        ["a.ts", "feat: a", "a\n", BODY],
        ["b.ts", "feat: b", "b\n", BODY],
        ["c.ts", "feat: c", "c\n", BODY],
      ],
    });
    return repo;
  }

  it("the static tool surface carries no mode text; only the live line names the mode (S12 round 6)", () => {
    const repo = chainRepo();
    setPrStrategyMode(repo.dir, "feature-main");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner(), cwd: repo.dir });
    expect(definition.description).not.toContain("mode active:");
    expect(definition.description).not.toContain("feature-main");
    expect(definition.description).not.toContain("chain candidate uses feature-branch-chain");
    expect((definition.promptGuidelines ?? []).join("\n")).not.toContain("mode active:");
    expect((definition.promptGuidelines ?? []).join("\n")).not.toContain("feature-main");
    expect(definition.description).toContain("pr-strategy skill");
    expect((definition.promptGuidelines ?? []).join("\n")).toContain("pr-strategy skill");
  });

  it("reading the pr-strategy skill appends the live mode line to the read result", async () => {
    const repo = chainRepo();
    type ToolResultHandler = (
      event: {
        toolName: string;
        input: unknown;
        content: readonly unknown[];
        isError?: boolean;
      },
      ctx: unknown,
    ) => { content?: readonly unknown[] } | undefined;
    const handlers: ToolResultHandler[] = [];
    prPublishExtension({
      registerTool: () => {},
      on: (event: string, handler: ToolResultHandler) => {
        if (event === "tool_result") handlers.push(handler);
      },
    } as never);
    expect(handlers).toHaveLength(1);
    const fire = handlers[0] as ToolResultHandler;
    const readFile = (path: string) =>
      fire(
        {
          toolName: "read",
          input: { path },
          content: [{ type: "text", text: "# PR Strategy" }],
          isError: false,
        },
        { cwd: repo.dir },
      );
    const blocksOf = (result: { content?: readonly unknown[] } | undefined) =>
      (result?.content ?? []) as { type: string; text: string }[];
    setPrStrategyMode(repo.dir, "stacked-main");
    const first = readFile("skills/pr-strategy/SKILL.md");
    const firstBlocks = blocksOf(first);
    expect(firstBlocks).toHaveLength(3);
    expect(firstBlocks[0]).toEqual({ type: "text", text: "# PR Strategy" });
    // The injected line is exactly `mode active: <mode>` — no decision rule.
    expect(firstBlocks[1]?.text).toBe("mode active: stacked-main");
    expect(firstBlocks[2]?.text).toBe(
      "pr_publish `checks`: the repo PR template has no checklist sections; pass []",
    );
    // Other files and other tools are untouched.
    expect(readFile("skills/pr-strategy/references/merge.md")).toBeUndefined();
    expect(readFile("README.md")).toBeUndefined();
    expect(
      fire(
        {
          toolName: "bash",
          input: { path: "skills/pr-strategy/SKILL.md" },
          content: [{ type: "text", text: "/bin/sh" }],
          isError: false,
        },
        { cwd: repo.dir },
      ),
    ).toBeUndefined();
    // Re-reading after a mode change carries the new mode.
    setPrStrategyMode(repo.dir, "ask");
    const second = readFile("skills/pr-strategy/SKILL.md");
    expect(blocksOf(second)[1]?.text).toBe("mode active: ask");
  });

  it("reading the pr-strategy skill appends the repo template's exact checklist items", () => {
    const repo = chainRepo();
    writeRepoTemplate(repo.dir, "## Summary\n\nProse only, no checklist.\n");
    type ToolResultHandler = (
      event: {
        toolName: string;
        input: unknown;
        content: readonly unknown[];
        isError?: boolean;
      },
      ctx: unknown,
    ) => { content?: readonly unknown[] } | undefined;
    const handlers: ToolResultHandler[] = [];
    prPublishExtension({
      registerTool: () => {},
      on: (event: string, handler: ToolResultHandler) => {
        if (event === "tool_result") handlers.push(handler);
      },
    } as never);
    const fire = handlers[0] as ToolResultHandler;
    const readSkill = () =>
      fire(
        {
          toolName: "read",
          input: { path: "skills/pr-strategy/SKILL.md" },
          content: [{ type: "text", text: "# PR Strategy" }],
          isError: false,
        },
        { cwd: repo.dir },
      );
    const checklistLine = (result: { content?: readonly unknown[] } | undefined) =>
      ((result?.content ?? []) as { type: string; text: string }[])[2]?.text;
    expect(checklistLine(readSkill())).toBe(
      "pr_publish `checks`: the repo PR template has no checklist sections; pass []",
    );
    writeFileSync(
      join(repo.dir, ".github", "PULL_REQUEST_TEMPLATE.md"),
      "## Type\n\n- [ ] `feat` — new behavior\n- [ ] `docs` — documentation only\n\n## Test plan\n\n- [ ] Lint, type check and tests pass locally\n",
      "utf8",
    );
    expect(checklistLine(readSkill())).toBe(
      'pr_publish `checks`: exact items from the repo PR template (pass only those that passed, [] if none): ["`feat` — new behavior","`docs` — documentation only","Lint, type check and tests pass locally"]',
    );
  });

  it("stacked-main mode publishes single-pr for a non-candidate and refuses the chain strategy", async () => {
    const repo = chainRepo();
    setPrStrategyMode(repo.dir, "stacked-main");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    const single = await execute(
      definition,
      {
        branch: "feat/modes",
        strategy: "single-pr",
        checks: [],
        body: ["Whole why.", "Whole tested."],
      },
      repo.dir,
    );
    expect((single.details as { ok: boolean }).ok).toBe(true);
    const singleText = JSON.stringify(single);
    expect(singleText).not.toContain("mode active: stacked-main");
    expect(fake.callsWith(["pr", "create"])).toHaveLength(1);
    await expect(
      execute(
        definition,
        {
          branch: "feat/modes",
          strategy: "feature-branch-chain",
          body: ["Whole chain why.", "Whole chain tested."],
        },
        repo.dir,
      ),
    ).rejects.toThrow(/\/pr-strategy/);
  });

  it("chain strategies publish with plain gh when gh stack is unavailable (S1)", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, { branch: "feat/modes", commits: candidateCommits() });
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake, ghStackAvailable: false });
    setPrStrategyMode(repo.dir, "ask");
    const first = await execute(
      definition,
      { branch: "feat/modes", strategy: "stacked-to-main", checks: [] },
      repo.dir,
    );
    expect((first.details as { ok: boolean; backend?: string }).ok).toBe(true);
    expect((first.details as { backend?: string }).backend).toBe("gh");
    expect(textOf(first)).toContain("backend: gh");
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"]).length).toBeGreaterThan(0);
    await expect(execute(definition, { action: "refresh" }, repo.dir)).rejects.toThrow(/action/);

    // single-pr works too and reports backend: gh.
    const one = makeRepo();
    makeSourceBranch(one.dir, {
      branch: "feat/one",
      commits: [["one.ts", "feat: one", "one\n", BODY]],
    });
    setPrStrategyMode(one.dir, "ask");
    const result = await execute(
      definition,
      {
        branch: "feat/one",
        strategy: "single-pr",
        checks: [],
        body: ["Whole why.", "Whole tested."],
      },
      one.dir,
    );
    expect((result.details as { ok: boolean; backend?: string }).ok).toBe(true);
    expect(textOf(result)).toContain("backend: gh");
  });

  it("mode contradiction still refuses a chain without gh stack (S1)", async () => {
    const repo = chainRepo();
    setPrStrategyMode(repo.dir, "single-pr");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake, ghStackAvailable: false });
    const error = await execute(
      definition,
      { branch: "feat/modes", strategy: "stacked-to-main" },
      repo.dir,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/contradicts the active/);
    expect(fake.bodies.size).toBe(0);
  });

  it("Cargo.lock lines do not make a branch a chain candidate (S11 round 7)", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/cargo-lock",
      commits: [
        ["a.ts", "feat: a", "a\n".repeat(200), BODY],
        ["b.ts", "feat: b", "b\n".repeat(200), BODY],
        ["Cargo.lock", "feat: c", "c\n".repeat(200), BODY],
      ],
    });
    setPrStrategyMode(repo.dir, "feature-main");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      execute(
        definition,
        {
          branch: "feat/cargo-lock",
          strategy: "feature-branch-chain",
          body: ["Whole chain why.", "Whole chain tested."],
        },
        repo.dir,
      ),
    ).rejects.toThrow(/candidate/);
    expect(fake.bodies.size).toBe(0);
  });

  it("unknown candidacy fails closed and never publishes a chain (S11 round 7)", async () => {
    const repo = chainRepo();
    class AmbiguousDiffRunner extends FakeGhRunner {
      override async git(args: readonly string[], cwd: string, env?: Record<string, string>) {
        if (args[0] === "diff" && args.includes("--numstat")) {
          return {
            stdout: "",
            stderr: "fatal: ambiguous argument 'main...feat/modes': both revision and filename",
            code: 128,
          };
        }
        return super.git(args, cwd, env);
      }
    }
    const fake = new AmbiguousDiffRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    const error = await execute(
      definition,
      { branch: "feat/modes", strategy: "stacked-to-main" },
      repo.dir,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/candidate/);
    expect(fake.bodies.size).toBe(0);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
  });
});

describe("pr_publish omitted strategy resolution (S1-S4)", () => {
  const BODY_TEXT = "What and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: medium";
  const WHOLE_BODY = ["Whole why.", "Whole tested."];

  function candidateRepo(branch = "feat/omit-candidate") {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, { branch, commits: candidateCommits() });
    return { repo, branch };
  }

  function nonCandidateRepo(branch = "feat/omit-small") {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch,
      commits: [
        ["a.ts", "feat: a", "a\n", BODY_TEXT],
        ["b.ts", "feat: b", "b\n", BODY_TEXT],
        ["c.ts", "feat: c", "c\n", BODY_TEXT],
      ],
    });
    return { repo, branch };
  }

  it("schema and surface state that strategy is optional and mode-resolved (S3)", () => {
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const schema = definition.parameters as {
      required?: string[];
      properties: Record<string, { description?: string }>;
    };
    expect(schema.required ?? []).not.toContain("strategy");
    expect(schema.properties.strategy?.description).toMatch(/optional/i);
    expect(definition.description).toMatch(/strategy.*optional/i);
    expect(definition.description).toMatch(/resolves? (it |the strategy )?from the active/i);
    expect((definition.promptGuidelines ?? []).join("\n")).toMatch(/optional/i);
  });

  it("single-pr mode: omitted strategy resolves to single-pr", async () => {
    const { repo, branch } = nonCandidateRepo();
    setPrStrategyMode(repo.dir, "single-pr");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(definition, { branch, checks: [], body: WHOLE_BODY }, repo.dir);
    expect((result.details as { ok: boolean; strategy?: string }).ok).toBe(true);
    expect((result.details as { strategy?: string }).strategy).toBe("single-pr");
  });

  it("single-pr mode: resolved single-pr still requires the body (S2)", async () => {
    const { repo, branch } = nonCandidateRepo();
    setPrStrategyMode(repo.dir, "single-pr");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    await expect(execute(definition, { branch, checks: [] }, repo.dir)).rejects.toThrow(
      /body is mandatory for single-pr/,
    );
  });

  it("feature-main mode: omitted strategy resolves a proven candidate to feature-branch-chain", async () => {
    const { repo, branch } = candidateRepo();
    setPrStrategyMode(repo.dir, "feature-main");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(definition, { branch, checks: [], body: WHOLE_BODY }, repo.dir);
    expect((result.details as { ok: boolean; strategy?: string }).ok).toBe(true);
    expect((result.details as { strategy?: string }).strategy).toBe("feature-branch-chain");
  });

  it("feature-main mode: resolved feature-branch-chain requires the whole-chain body (S2)", async () => {
    const { repo, branch } = candidateRepo();
    setPrStrategyMode(repo.dir, "feature-main");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    await expect(execute(definition, { branch, checks: [] }, repo.dir)).rejects.toThrow(
      /body is mandatory for feature-branch-chain/,
    );
  });

  it("feature-main mode: omitted strategy resolves a non-candidate to single-pr", async () => {
    const { repo, branch } = nonCandidateRepo();
    setPrStrategyMode(repo.dir, "feature-main");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(definition, { branch, checks: [], body: WHOLE_BODY }, repo.dir);
    expect((result.details as { ok: boolean; strategy?: string }).ok).toBe(true);
    expect((result.details as { strategy?: string }).strategy).toBe("single-pr");
  });

  it("stacked-main mode: omitted strategy resolves a proven candidate to stacked-to-main without a body", async () => {
    const { repo, branch } = candidateRepo();
    setPrStrategyMode(repo.dir, "stacked-main");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(definition, { branch, checks: [] }, repo.dir);
    expect((result.details as { ok: boolean; strategy?: string }).ok).toBe(true);
    expect((result.details as { strategy?: string }).strategy).toBe("stacked-to-main");
  });

  it("stacked-main mode: omitted strategy resolves a non-candidate to single-pr", async () => {
    const { repo, branch } = nonCandidateRepo();
    setPrStrategyMode(repo.dir, "stacked-main");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(definition, { branch, checks: [], body: WHOLE_BODY }, repo.dir);
    expect((result.details as { ok: boolean; strategy?: string }).ok).toBe(true);
    expect((result.details as { strategy?: string }).strategy).toBe("single-pr");
  });

  it("ask mode: omitted strategy is refused until the caller chooses and passes one, before any mutation", async () => {
    const { repo, branch } = candidateRepo();
    setPrStrategyMode(repo.dir, "ask");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    const error = await execute(
      definition,
      { branch, checks: [], body: WHOLE_BODY },
      repo.dir,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/ask/);
    expect(message).toMatch(/choose/);
    expect(message).toMatch(/pass/);
    for (const strategy of ["stacked-to-main", "feature-branch-chain", "single-pr"]) {
      expect(message).toContain(strategy);
    }
    expect(fake.bodies.size).toBe(0);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });

  it("chain mode: unknown candidacy with an omitted strategy fails closed before any mutation", async () => {
    const { repo, branch } = candidateRepo();
    setPrStrategyMode(repo.dir, "feature-main");
    class AmbiguousDiffRunner extends FakeGhRunner {
      override async git(args: readonly string[], cwd: string, env?: Record<string, string>) {
        if (args[0] === "diff" && args.includes("--numstat")) {
          return {
            stdout: "",
            stderr: "fatal: ambiguous argument 'main...feat/omit-candidate'",
            code: 128,
          };
        }
        return super.git(args, cwd, env);
      }
    }
    const fake = new AmbiguousDiffRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    const error = await execute(
      definition,
      { branch, checks: [], body: WHOLE_BODY },
      repo.dir,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/candidacy|candidate/);
    expect(fake.bodies.size).toBe(0);
    expect(fake.callsWith(["stack", "init"])).toHaveLength(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });

  it("ask mode: omitted strategy resolves a non-candidate to single-pr", async () => {
    const { repo, branch } = nonCandidateRepo();
    setPrStrategyMode(repo.dir, "ask");
    const definition = prPublishToolDefinition({ runner: new FakeGhRunner() });
    const result = await execute(definition, { branch, checks: [], body: WHOLE_BODY }, repo.dir);
    expect((result.details as { ok: boolean; strategy?: string }).ok).toBe(true);
    expect((result.details as { strategy?: string }).strategy).toBe("single-pr");
  });

  it.each([null, 0, ""])(
    "explicit malformed strategy %j is refused before mutation",
    async (strategy) => {
      const { repo, branch } = candidateRepo();
      setPrStrategyMode(repo.dir, "single-pr");
      const fake = new FakeGhRunner();
      const definition = prPublishToolDefinition({ runner: fake });
      await expect(
        execute(definition, { branch, strategy, checks: [], body: WHOLE_BODY } as never, repo.dir),
      ).rejects.toThrow(/strategy is required and must be a non-empty string/);
      expect(fake.bodies.size).toBe(0);
      expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
    },
  );

  it("explicit strategy body validation precedes the foreign-workspace refusal (PRESERVE)", async () => {
    const { repo, branch } = nonCandidateRepo();
    setPrStrategyMode(repo.dir, "single-pr");
    const foreign = makeRepo();
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      execute(
        definition,
        { branch, strategy: "single-pr", workspace: foreign.dir, checks: [] },
        repo.dir,
      ),
    ).rejects.toThrow(/body is mandatory for single-pr/);
    expect(fake.bodies.size).toBe(0);
    expect(fake.callsWith(["pr", "create"])).toHaveLength(0);
  });

  it("explicit strategy keeps its mode refusal (PRESERVE)", async () => {
    const { repo, branch } = candidateRepo();
    setPrStrategyMode(repo.dir, "single-pr");
    const fake = new FakeGhRunner();
    const definition = prPublishToolDefinition({ runner: fake });
    await expect(
      execute(definition, { branch, strategy: "stacked-to-main", checks: [] }, repo.dir),
    ).rejects.toThrow(/contradicts the active/);
    expect(fake.bodies.size).toBe(0);
  });
});

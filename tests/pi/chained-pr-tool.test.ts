import { afterEach, describe, expect, it } from "vitest";
import chainedPrExtension, {
  CHAINED_PR_TOOL,
  chainedPrToolDefinition,
} from "../../extensions/chained-pr.ts";
import type { PiContext, PiToolDefinition, PiToolExecutionResult } from "../../lib/api.ts";
import {
  cleanupTempDirs,
  FakeGhRunner,
  makeRepo,
  makeSourceBranch,
} from "../core/chained-pr/helpers.ts";

afterEach(() => cleanupTempDirs());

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

function textOf(result: PiToolExecutionResult): string {
  return result.content
    .map((item) =>
      typeof item === "object" && item !== null && "text" in item
        ? String((item as { text: unknown }).text)
        : "",
    )
    .join("");
}

describe("chained_pr tool extension", () => {
  it("registers chained_pr with the documented JSON Schema", () => {
    const registered: PiToolDefinition[] = [];
    chainedPrExtension({ registerTool: (definition) => registered.push(definition) });
    expect(registered.map((definition) => definition.name)).toEqual([CHAINED_PR_TOOL]);
    const definition = registered[0] as PiToolDefinition;
    const schema = definition.parameters as {
      additionalProperties: boolean;
      properties: Record<string, { enum?: string[]; type?: string }>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual([
      "action",
      "base",
      "branch",
      "issue",
      "strategy",
    ]);
    expect(schema.properties.strategy?.enum).toEqual(["stacked-to-main", "feature-branch-chain"]);
    expect(schema.properties.action?.enum).toEqual(["build", "refresh"]);
    expect(definition.exposure).toBe("codemode");
    expect(definition.promptSnippet).toBe(
      "Publish or refresh a chained/stacked PR chain (chained_pr)",
    );
    expect(definition.description).toContain("exit 9 means the repository forbids stacks");
    const guidelines = (definition.promptGuidelines ?? []).join("\n");
    expect(guidelines).toContain("tools.chained_pr");
    expect(guidelines).toContain("Ask the user for stacked-to-main vs feature-branch-chain");
    // A host without registerTool never breaks extension loading.
    expect(() => chainedPrExtension(null)).not.toThrow();
    expect(() => chainedPrExtension({})).not.toThrow();
  });

  it("build calls the chain orchestrator and returns a compact summary", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/tool-demo",
      commits: [
        ["a.txt", "feat: add a"],
        ["b.txt", "fix: fix b"],
      ],
    });
    const gh = new FakeGhRunner({
      labels: ["type:feature", "feature", "feat", "type:bug", "bug"],
    });
    const definition = chainedPrToolDefinition({ runner: gh });
    const result = await execute(
      definition,
      { branch: "feat/tool-demo", strategy: "stacked-to-main" },
      repo.dir,
    );
    const text = textOf(result);
    expect(text).toContain("ok publish stacked-to-main");
    expect(text).toContain("feat/add-a");
    expect(text).toContain("fix/fix-b");
    expect(text.split("\n").length).toBeLessThanOrEqual(12);
    // Compact: no PR bodies in the tool output.
    expect(text).not.toContain("## Chain Context");
    expect((result.details as { ok: boolean }).ok).toBe(true);
  });

  it("reports a failed chain as an ok:false outcome instead of throwing", async () => {
    const repo = makeRepo();
    makeSourceBranch(repo.dir, {
      branch: "feat/disabled",
      commits: [
        ["a.txt", "feat: add a"],
        ["b.txt", "fix: fix b"],
      ],
    });
    const gh = new FakeGhRunner({ submitCode: 9 });
    const definition = chainedPrToolDefinition({ runner: gh });
    const result = await execute(
      definition,
      { branch: "feat/disabled", strategy: "stacked-to-main" },
      repo.dir,
    );
    const text = textOf(result);
    expect(text).toContain("failed publish stacked-to-main");
    expect(text).toContain("code=9");
    expect(text).toContain("recommendation: single-pr");
    expect((result.details as { ok: boolean }).ok).toBe(false);
  });

  it("validates fields before touching the repository", async () => {
    const definition = chainedPrToolDefinition({ runner: new FakeGhRunner() });
    await expect(execute(definition, { action: "destroy" }, "/tmp")).rejects.toThrow(/action/);
    await expect(execute(definition, { branch: "feat/x" }, "/tmp")).rejects.toThrow(/strategy/);
    await expect(
      execute(definition, { branch: "feat/x", strategy: "stacked-to-main", issue: 0 }, "/tmp"),
    ).rejects.toThrow(/issue/);
    await expect(
      execute(definition, { action: "refresh", strategy: "stacked-to-main" }, "/tmp"),
    ).rejects.toThrow(/refresh accepts only/);
    await expect(
      execute(definition, { branch: "feat/x", strategy: "nope" }, "/tmp"),
    ).rejects.toThrow(/strategy/);
  });
});

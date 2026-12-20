import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type { PiToolInfo } from "../../lib/api.ts";
import { NO_MANAGED_WORKSPACE_REASON } from "../../lib/delegation.ts";
import { primaryCheckoutReason, UNKNOWN_PRIMARY_BRANCH_REASON } from "../../lib/guard.ts";
import { childSnapshotRef, createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { integrateRetained } from "../../lib/reconcile/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, readIndexBytes, tryGit, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const BACKGROUND_RESULT = "gentle-agents.result";

let h: LifecycleFixture;
let installed: InstalledExtension | null = null;
let pi: FakePi;
let ctx: FakeContext;
let counter = 0;

const PI_TOOLS: PiToolInfo[] = SHELL_TOOLS.map((tool) => ({
  name: tool.name,
  parameters: {
    type: "object",
    properties: Object.fromEntries(
      (tool.parameters ?? []).map((name) => [name, { type: "string" }]),
    ),
  },
}));

beforeEach(async () => {
  h = await setupLifecycle();
  await writeFileAt(h.repo, "src.ts", "base source\n");
  await commitAll(h.repo, "files");
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await h.cleanup();
});

async function start(cwd: string): Promise<void> {
  pi = createFakePi({ settings: {}, tools: PI_TOOLS });
  installed = install(pi, { stateDir: h.stateDir, mergeCycle: async () => null });
  ctx = createFakeContext({ cwd, recordedCwd: cwd });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
}

async function managedParent(): Promise<WorkspaceRecord> {
  return createRootWorkspace({ ...h.context(), name: "parent" });
}

interface LaunchResult {
  callResult: unknown;
  input: Record<string, unknown>;
  delegationId: string;
  childId: string;
  childPath: string;
}

async function launch(agent = "worker", toolCallId = `launch-${++counter}`): Promise<LaunchResult> {
  const input: Record<string, unknown> = { agent, task: "implement", mode: "task" };
  const callResult = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId, input },
    ctx,
  );
  const delegation = h.registry.delegations.list().at(-1);
  if (delegation === undefined) throw new Error("expected one delegation");
  const child =
    delegation.childWorkspaceId === null
      ? null
      : h.registry.workspaces.get(delegation.childWorkspaceId);
  if (child === null) throw new Error("expected one child workspace");
  return {
    callResult,
    input,
    delegationId: delegation.id,
    childId: child.id,
    childPath: child.path,
  };
}

interface PrimaryToManagedRootResult {
  root: WorkspaceRecord;
  child: WorkspaceRecord;
  integrationId: string;
  delegationId: string;
}

/**
 * A primary-bound session (`session-1`, cwd = primary checkout) launches a delegation whose
 * parent is a managed root workspace named by `workspace_root` — the shape the real defect
 * recorded: the launching session is associated with that root, but the live binding stays
 * primary. Completes the worker so a retained integration exists.
 */
async function launchPrimaryIntoManagedRoot(options: {
  branch: string;
  callId: string;
  associateSession: boolean;
  edit: string;
}): Promise<PrimaryToManagedRootResult> {
  await git(h.repo, ["checkout", "-q", "-b", options.branch]);
  await start(h.repo);
  expect(installed?.state()?.binding.kind).toBe("primary");
  const root = await managedParent();
  expect(root.kind).toBe("root");
  expect(root.path).not.toBe(h.repo);
  if (options.associateSession) {
    h.registry.sessions.upsert({
      id: "session-1",
      repositoryId: root.repositoryId,
      name: "primary owner",
    });
    h.registry.associations.append({
      sessionId: "session-1",
      workspaceId: root.id,
      cwd: root.path,
    });
  }
  const input: Record<string, unknown> = {
    agent: "worker",
    task: "implement",
    mode: "task",
    workspace_root: root.path,
  };
  const call = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId: options.callId, input },
    ctx,
  );
  expect(call).toBeUndefined();
  const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
  if (child === undefined) throw new Error("expected child workspace");
  expect(child.parentWorkspaceId).toBe(root.id);
  const delegation = h.registry.delegations.list({ childWorkspaceId: child.id })[0];
  if (delegation === undefined) throw new Error("expected delegation");
  expect(delegation.parentWorkspaceId).toBe(root.id);
  expect(delegation.launchingSessionId).toBe("session-1");
  await writeFileAt(child.path, "src.ts", options.edit);
  const result = await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId: options.callId,
      input,
      content: [{ type: "text", text: "Subagent worker finished." }],
      details: { gentleAgents: { taskId: `task-${options.callId}`, status: "completed" } },
      isError: false,
    },
    ctx,
  );
  expect(blockText(result)).toContain(child.path);
  const integration = h.registry.integrations.listForWorkspace(child.id)[0];
  if (integration === undefined) throw new Error("expected retained integration");
  // The deciding session is still the primary one that launched the delegation.
  expect(installed?.state()?.binding.kind).toBe("primary");
  expect(installed?.state()?.sessionId).toBe("session-1");
  return { root, child, integrationId: integration.id, delegationId: delegation.id };
}

function blockText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
  return content.at(-1)?.text ?? "";
}

function messageText(result: unknown): string {
  const content = (result as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== "string")
    throw new Error(`expected message content: ${JSON.stringify(result)}`);
  return content;
}

function integrationMessageSince(before: number): string {
  const sent = pi.sentMessages
    .slice(before)
    .filter((message) => message.customType === "pi-workspaces.integration");
  if (sent.length !== 1 || typeof sent[0]?.content !== "string") {
    throw new Error(`expected one integration message, received ${JSON.stringify(sent)}`);
  }
  return sent[0].content;
}

describe("primary-checkout delegation", () => {
  it("isolates a worker launched from primary on a non-default branch without workspace_root", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/delegate"]);
    await start(h.repo);
    expect(installed?.state()?.binding.kind).toBe("primary");

    const input: Record<string, unknown> = { agent: "worker", task: "implement" };
    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: "primary-feature", input },
      ctx,
    );

    expect(result).toBeUndefined();
    const children = h.registry.workspaces.list({ provenance: "delegated" });
    expect(children).toHaveLength(1);
    const child = children[0];
    if (child === undefined) throw new Error("expected child workspace");
    expect(existsSync(child.path)).toBe(true);
    expect(child.path).not.toBe(h.repo);
    expect(input.workspace_root).toBe(child.path);
    const parent =
      child.parentWorkspaceId === null ? null : h.registry.workspaces.get(child.parentWorkspaceId);
    expect(parent?.path).toBe(h.repo);
    const delegation = h.registry.delegations.list({ childWorkspaceId: child.id })[0];
    expect(delegation?.parentWorkspaceId).toBe(parent?.id);
  });

  it("allows workspace_root naming primary when the primary is on a non-default branch", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/explicit"]);
    await start(h.repo);

    const input: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      workspace_root: h.repo,
    };
    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: "primary-explicit", input },
      ctx,
    );

    expect(result).toBeUndefined();
    const children = h.registry.workspaces.list({ provenance: "delegated" });
    expect(children).toHaveLength(1);
    const child = children[0];
    if (child === undefined) throw new Error("expected child workspace");
    expect(input.workspace_root).toBe(child.path);
    expect(child.path).not.toBe(h.repo);
    const parent =
      child.parentWorkspaceId === null ? null : h.registry.workspaces.get(child.parentWorkspaceId);
    expect(parent?.path).toBe(h.repo);
  });

  it("integrates a child launched from primary on a feature branch back into the primary checkout", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/integrate"]);
    await start(h.repo);
    const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "task" };
    const call = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: "primary-integrate", input },
      ctx,
    );
    expect(call).toBeUndefined();
    const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
    if (child === undefined) throw new Error("expected child workspace");
    const delegation = h.registry.delegations.list({ childWorkspaceId: child.id })[0];
    if (delegation === undefined) throw new Error("expected delegation");
    await writeFileAt(child.path, "src.ts", "feature worker edit\n");

    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "primary-integrate",
        input,
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "task-primary-integrate", status: "completed" } },
        isError: false,
      },
      ctx,
    );
    expect(blockText(result)).toContain(child.path);
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    if (integration === undefined) throw new Error("expected retained integration");
    // The retained result is not applied until the parent decides.
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("base source\n");

    const merged = await integrateRetained({
      registry: h.registry,
      config: h.config,
      integrationId: integration.id,
      stateDir: h.stateDir,
      lockDir: h.stateDir,
    });

    expect(merged.status).toBe("merged");
    expect(merged.applied).toBe(true);
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("feature worker edit\n");
  });

  it("lets a primary session integrate its primary-parent result on the feature branch", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/primary-reconcile"]);
    await start(h.repo);
    const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "task" };
    const callId = "primary-reconcile-launch";
    const call = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
      ctx,
    );
    expect(call).toBeUndefined();
    const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
    if (child === undefined) throw new Error("expected child workspace");
    await writeFileAt(child.path, "src.ts", "primary reconcile edit\n");
    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callId,
        input,
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "task-primary-reconcile", status: "completed" } },
        isError: false,
      },
      ctx,
    );
    expect(blockText(result)).toContain(child.path);
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    if (integration === undefined) throw new Error("expected retained integration");

    const tool = pi.tools.get("candidate_changes");
    if (tool === undefined) throw new Error("candidate_changes is not registered");
    const reconcile = async (params: unknown): Promise<string> => {
      const executed = await tool.execute(
        `reconcile-${++counter}`,
        params,
        undefined,
        undefined,
        ctx,
      );
      return executed.content
        .map((item) =>
          typeof item === "object" && item !== null && "text" in item
            ? String((item as { text: unknown }).text)
            : "",
        )
        .join("\n");
    };

    const integrated = await reconcile({ action: "integrate", id: integration.id });
    expect(integrated).toContain("integrated:");
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("primary reconcile edit\n");
    expect((await git(h.repo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
      "feature/primary-reconcile",
    );
    expect(await git(h.repo, ["show", "main:src.ts"])).toBe("base source\n");
    expect(existsSync(child.path)).toBe(false);
  });

  it("refuses another primary session from integrating or discarding a result it did not launch", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/other-session"]);
    await start(h.repo);
    const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "task" };
    const callId = "primary-owner-launch";
    await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
      ctx,
    );
    const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
    if (child === undefined) throw new Error("expected child workspace");
    await writeFileAt(child.path, "src.ts", "owned primary edit\n");
    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callId,
        input,
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "task-owner", status: "completed" } },
        isError: false,
      },
      ctx,
    );
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    if (integration === undefined) throw new Error("expected retained integration");
    const delegation = h.registry.delegations.get(integration.delegationId ?? "");
    expect(delegation?.launchingSessionId).toBe("session-1");

    const otherPi = createFakePi({ settings: {}, tools: PI_TOOLS });
    const otherInstalled = install(otherPi, {
      stateDir: h.stateDir,
      mergeCycle: async () => null,
    });
    const otherCtx = createFakeContext({
      cwd: h.repo,
      recordedCwd: h.repo,
      sessionId: "session-2",
    });
    const before = {
      delegations: h.registry.delegations.list(),
      integrations: h.registry.integrations.listForWorkspace(child.id),
      childBytes: await readFile(join(child.path, "src.ts"), "utf8"),
      parentBytes: await readFile(join(h.repo, "src.ts"), "utf8"),
      status: (await git(h.repo, ["status", "--porcelain=v2"])).trimEnd(),
      head: (await git(h.repo, ["rev-parse", "HEAD"])).trim(),
      index: await readIndexBytes(h.repo),
    };
    try {
      await otherPi.fire("session_start", { type: "session_start", reason: "startup" }, otherCtx);
      const tool = otherPi.tools.get("candidate_changes");
      if (tool === undefined) throw new Error("candidate_changes is not registered");
      for (const action of ["integrate", "discard"] as const) {
        await expect(
          tool.execute(
            `other-${action}`,
            { action, id: integration.id },
            undefined,
            undefined,
            otherCtx,
          ),
        ).rejects.toThrow(/session|launch/i);
      }
    } finally {
      await otherInstalled.close();
    }

    expect(h.registry.delegations.list()).toEqual(before.delegations);
    expect(h.registry.integrations.listForWorkspace(child.id)).toEqual(before.integrations);
    expect(h.registry.integrations.get(integration.id)?.status).toBe("pending");
    expect(existsSync(child.path)).toBe(true);
    expect(await readFile(join(child.path, "src.ts"), "utf8")).toBe(before.childBytes);
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe(before.parentBytes);
    expect((await git(h.repo, ["status", "--porcelain=v2"])).trimEnd()).toBe(before.status);
    expect((await git(h.repo, ["rev-parse", "HEAD"])).trim()).toBe(before.head);
    expect(await readIndexBytes(h.repo)).toEqual(before.index);
  });

  it("lets a primary session integrate its own result launched into an associated managed root", async () => {
    const { root, child, integrationId } = await launchPrimaryIntoManagedRoot({
      branch: "feature/associated-root",
      callId: "associated-root-launch",
      associateSession: true,
      edit: "associated root edit\n",
    });

    const tool = pi.tools.get("candidate_changes");
    if (tool === undefined) throw new Error("candidate_changes is not registered");
    const executed = await tool.execute(
      `reconcile-${++counter}`,
      { action: "integrate", id: integrationId },
      undefined,
      undefined,
      ctx,
    );
    const text = executed.content
      .map((item) =>
        typeof item === "object" && item !== null && "text" in item
          ? String((item as { text: unknown }).text)
          : "",
      )
      .join("\n");

    expect(text).toContain("integrated:");
    // Applied to the managed root parent, not to the primary checkout.
    expect(await readFile(join(root.path, "src.ts"), "utf8")).toBe("associated root edit\n");
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("base source\n");
    expect(existsSync(child.path)).toBe(false);
    expect(h.registry.integrations.get(integrationId)?.status).toBe("merged");
  });

  it("refuses a primary launcher whose parent root is not associated with its session, truthfully", async () => {
    const { root, child, integrationId } = await launchPrimaryIntoManagedRoot({
      branch: "feature/unassociated-root",
      callId: "unassociated-root-launch",
      associateSession: false,
      edit: "unassociated root edit\n",
    });
    expect(
      h.registry.associations
        .listForSession("session-1")
        .some((row) => row.workspaceId === root.id),
    ).toBe(false);

    const tool = pi.tools.get("candidate_changes");
    if (tool === undefined) throw new Error("candidate_changes is not registered");
    for (const action of ["integrate", "discard"] as const) {
      let caught: unknown;
      try {
        await tool.execute(
          `unassociated-${action}`,
          { action, id: integrationId },
          undefined,
          undefined,
          ctx,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      // The anchor existing refusal tests rely on still matches...
      expect(message).toMatch(/session|launch/i);
      // ...but the cause is stated truthfully: this session DID launch it; the parent
      // workspace is simply not associated with (owned by) this session.
      expect(message).toContain("launched this result");
      expect(message).toMatch(/not associated with this session/);
      expect(message).not.toContain("did not launch it");
    }

    // Rejected input left the retained result untouched.
    expect(h.registry.integrations.get(integrationId)?.status).toBe("pending");
    expect(existsSync(child.path)).toBe(true);
    expect(await readFile(join(child.path, "src.ts"), "utf8")).toBe("unassociated root edit\n");
    expect(await readFile(join(root.path, "src.ts"), "utf8")).toBe("base source\n");
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("base source\n");
  });

  it.each([false, true])(
    "refuses integrate from primary after switching back to the principal branch (alias: %s)",
    async (useAlias) => {
      await git(h.repo, ["checkout", "-q", "-b", "feature/primary-switch"]);
      await start(h.repo);
      const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "task" };
      const callId = "primary-switch-launch";
      await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
        ctx,
      );
      const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
      if (child === undefined) throw new Error("expected child workspace");
      await writeFileAt(child.path, "src.ts", "feature edit\n");
      await pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: RUN_TOOL,
          toolCallId: callId,
          input,
          content: [{ type: "text", text: "Subagent worker finished." }],
          details: { gentleAgents: { taskId: "task-primary-switch", status: "completed" } },
          isError: false,
        },
        ctx,
      );
      const integration = h.registry.integrations.listForWorkspace(child.id)[0];
      if (integration === undefined) throw new Error("expected retained integration");

      await git(h.repo, ["checkout", "-q", "main"]);
      if (useAlias) {
        await git(h.repo, ["symbolic-ref", "refs/heads/probe-alias", "refs/heads/main"]);
        await git(h.repo, ["symbolic-ref", "HEAD", "refs/heads/probe-alias"]);
      }
      const before = {
        status: (await git(h.repo, ["status", "--porcelain=v2"])).trimEnd(),
        head: (await git(h.repo, ["rev-parse", "HEAD"])).trim(),
        index: await readIndexBytes(h.repo),
      };
      const tool = pi.tools.get("candidate_changes");
      if (tool === undefined) throw new Error("candidate_changes is not registered");
      const executed = await tool.execute(
        `reconcile-${++counter}`,
        { action: "integrate", id: integration.id },
        undefined,
        undefined,
        ctx,
      );
      const text = executed.content
        .map((item) =>
          typeof item === "object" && item !== null && "text" in item
            ? String((item as { text: unknown }).text)
            : "",
        )
        .join("\n");

      expect(text).toBe(primaryCheckoutReason("main"));
      expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("base source\n");
      expect((await git(h.repo, ["status", "--porcelain=v2"])).trimEnd()).toBe(before.status);
      expect((await git(h.repo, ["rev-parse", "HEAD"])).trim()).toBe(before.head);
      expect(await readIndexBytes(h.repo)).toEqual(before.index);
      expect(h.registry.integrations.get(integration.id)?.status).toBe("pending");
      expect(existsSync(child.path)).toBe(true);
    },
  );

  it("refuses integrate from primary when the primary branch cannot be read", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/primary-detached"]);
    await start(h.repo);
    const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "task" };
    const callId = "primary-detached-launch";
    await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
      ctx,
    );
    const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
    if (child === undefined) throw new Error("expected child workspace");
    await writeFileAt(child.path, "src.ts", "detached feature edit\n");
    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callId,
        input,
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "task-primary-detached", status: "completed" } },
        isError: false,
      },
      ctx,
    );
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    if (integration === undefined) throw new Error("expected retained integration");

    await git(h.repo, ["checkout", "--detach", "HEAD"]);
    const beforeStatus = (await git(h.repo, ["status", "--porcelain=v2"])).trimEnd();
    const beforeHead = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
    const beforeIndex = await readIndexBytes(h.repo);
    const tool = pi.tools.get("candidate_changes");
    if (tool === undefined) throw new Error("candidate_changes is not registered");
    const executed = await tool.execute(
      `reconcile-${++counter}`,
      { action: "integrate", id: integration.id },
      undefined,
      undefined,
      ctx,
    );
    const text = executed.content
      .map((item) =>
        typeof item === "object" && item !== null && "text" in item
          ? String((item as { text: unknown }).text)
          : "",
      )
      .join("\n");

    expect(text).toBe(UNKNOWN_PRIMARY_BRANCH_REASON);
    expect(await readFile(join(h.repo, "src.ts"), "utf8")).toBe("base source\n");
    expect((await git(h.repo, ["status", "--porcelain=v2"])).trimEnd()).toBe(beforeStatus);
    expect((await git(h.repo, ["rev-parse", "HEAD"])).trim()).toBe(beforeHead);
    expect(await readIndexBytes(h.repo)).toEqual(beforeIndex);
    expect(h.registry.integrations.get(integration.id)?.status).toBe("pending");
    expect(existsSync(child.path)).toBe(true);
  });

  it("blocks with the guard refusal on the principal branch, without creating anything", async () => {
    await start(h.repo);
    const before = h.registry.workspaces.list();
    const worktreesBefore = await git(h.repo, ["worktree", "list", "--porcelain"]);

    const result = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: RUN_TOOL,
        toolCallId: "primary-main",
        input: { agent: "worker", task: "implement" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;

    expect(result?.block).toBe(true);
    expect(result?.reason).toBe(primaryCheckoutReason("main"));
    expect(result?.reason).not.toMatch(/no managed workspace is bound/);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(before);
    expect(await git(h.repo, ["worktree", "list", "--porcelain"])).toBe(worktreesBefore);
  });

  it("blocks workspace_root naming primary on the principal branch with the guard refusal", async () => {
    await start(h.repo);
    const before = h.registry.workspaces.list();

    const result = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: RUN_TOOL,
        toolCallId: "primary-main-explicit",
        input: { agent: "worker", task: "implement", workspace_root: h.repo },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;

    expect(result?.block).toBe(true);
    expect(result?.reason).toBe(primaryCheckoutReason("main"));
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(before);
  });

  it("blocks with the unknown-branch refusal when the primary branch cannot be read", async () => {
    await git(h.repo, ["checkout", "--detach", "HEAD"]);
    await start(h.repo);

    const result = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: RUN_TOOL,
        toolCallId: "primary-detached",
        input: { agent: "worker", task: "implement" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;

    expect(result?.block).toBe(true);
    expect(result?.reason).toBe(UNKNOWN_PRIMARY_BRANCH_REASON);
    expect(h.registry.delegations.list()).toHaveLength(0);
  });
});

describe("native task id retention", () => {
  it.each([
    ["details.gentleAgents.taskId", { gentleAgents: { taskId: "task-fg-1", status: "completed" } }],
    ["details.taskId", { taskId: "task-fg-1", status: "completed" }],
    ["details.task_id", { task_id: "task-fg-1", status: "completed" }],
  ])(
    "attaches the native task id from %s on tool_result and retains the result",
    async (_label, details) => {
      const parent = await managedParent();
      await start(parent.path);
      const launched = await launch("worker", `launch-${_label}`);
      expect(h.registry.delegations.get(launched.delegationId)?.taskId).toBeNull();
      await writeFileAt(launched.childPath, "src.ts", "worker edit\n");

      const result = await pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName: RUN_TOOL,
          toolCallId: `launch-${_label}`,
          input: launched.input,
          content: [{ type: "text", text: "Subagent worker finished." }],
          details,
          isError: false,
        },
        ctx,
      );

      const block = blockText(result);
      const delegation = h.registry.delegations.get(launched.delegationId);
      expect(delegation?.taskId).toBe("task-fg-1");
      expect(delegation?.executionStatus).toBe("succeeded");
      expect(delegation?.integrationStatus).toBe("pending");
      const integrations = h.registry.integrations.listForWorkspace(launched.childId);
      expect(integrations).toHaveLength(1);
      expect(integrations[0]?.status).toBe("pending");
      const id = integrations[0]?.id ?? "missing integration id";
      expect(block).toContain(launched.childPath);
      expect(block).toContain(`isolated worktree ${launched.childPath}`);
      expect(block).toContain(`candidate changes ${id} in isolated worktree ${launched.childPath}`);
      expect(block).not.toContain("candidate_changes(");
      expect(block).not.toContain("inspect");
      expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("base source\n");
    },
  );

  it("correlates a completion carrying a top-level task_id", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const launched = await launch("worker", "top-level-launch");
    await writeFileAt(launched.childPath, "src.ts", "top-level edit\n");

    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "top-level-launch",
        input: launched.input,
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { status: "completed" },
        task_id: "native-top-level",
        isError: false,
      },
      ctx,
    );

    const delegation = h.registry.delegations.get(launched.delegationId);
    expect(delegation?.taskId).toBe("native-top-level");
    expect(delegation?.executionStatus).toBe("succeeded");
    const integrations = h.registry.integrations.listForWorkspace(launched.childId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    expect(blockText(result)).toContain(integrations[0]?.id ?? "missing integration id");
  });

  it("attaches each task id to its own delegation for two pending launches and ignores an ambiguous background completion", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const first = await launch("worker", "two-launch-1");
    const second = await launch("worker", "two-launch-2");
    await writeFileAt(first.childPath, "first.ts", "first edit\n");
    await writeFileAt(second.childPath, "second.ts", "second edit\n");

    const ambiguous = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Background done.",
          display: true,
          timestamp: 1_700_000_000_500,
          details: { gentleAgents: { taskId: "task-two", status: "completed" } },
        },
      },
      ctx,
    );
    expect(ambiguous).toBeUndefined();
    expect(h.registry.delegations.get(first.delegationId)?.taskId).toBeNull();
    expect(h.registry.delegations.get(second.delegationId)?.taskId).toBeNull();
    expect(h.registry.integrations.listForWorkspace(first.childId)).toHaveLength(0);
    expect(h.registry.integrations.listForWorkspace(second.childId)).toHaveLength(0);

    const secondAck = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "two-launch-2",
        input: second.input,
        content: [{ type: "text", text: "Started second in background." }],
        details: { gentleAgents: { taskId: "task-two", status: "running" } },
        isError: false,
      },
      ctx,
    );
    const firstAck = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "two-launch-1",
        input: first.input,
        content: [{ type: "text", text: "Started first in background." }],
        details: { gentleAgents: { taskId: "task-one", status: "running" } },
        isError: false,
      },
      ctx,
    );
    expect(secondAck).toBeUndefined();
    expect(firstAck).toBeUndefined();
    expect(h.registry.delegations.get(second.delegationId)?.taskId).toBe("task-two");
    expect(h.registry.delegations.get(first.delegationId)?.taskId).toBe("task-one");

    const beforeFirst = pi.sentMessages.length;
    const firstDone = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "First finished.",
          display: true,
          timestamp: 1_700_000_000_501,
          details: { gentleAgents: { taskId: "task-one", status: "completed" } },
        },
      },
      ctx,
    );
    const firstIntegration = integrationMessageSince(beforeFirst);
    const beforeSecond = pi.sentMessages.length;
    const secondDone = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Second finished.",
          display: true,
          timestamp: 1_700_000_000_502,
          details: { gentleAgents: { taskId: "task-two", status: "completed" } },
        },
      },
      ctx,
    );
    const secondIntegration = integrationMessageSince(beforeSecond);
    expect(firstDone).toMatchObject({
      message: {
        content: "First finished.",
        details: { "pi-workspaces.integrationDelivered": true },
      },
    });
    expect(secondDone).toMatchObject({
      message: {
        content: "Second finished.",
        details: { "pi-workspaces.integrationDelivered": true },
      },
    });

    expect(firstIntegration).toContain(first.childPath);
    expect(firstIntegration).not.toContain(second.childPath);
    expect(secondIntegration).toContain(second.childPath);
    expect(secondIntegration).not.toContain(first.childPath);
    const firstIntegrations = h.registry.integrations.listForWorkspace(first.childId);
    const secondIntegrations = h.registry.integrations.listForWorkspace(second.childId);
    expect(firstIntegrations).toHaveLength(1);
    expect(secondIntegrations).toHaveLength(1);
    expect(firstIntegrations[0]?.delegationId).toBe(first.delegationId);
    expect(secondIntegrations[0]?.delegationId).toBe(second.delegationId);
    expect(firstIntegration).toContain(firstIntegrations[0]?.id ?? "missing integration id");
    expect(secondIntegration).toContain(secondIntegrations[0]?.id ?? "missing integration id");
  });

  it("reports the worktree when the native ack resolves omitted mode to background", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };
    const callId = "omitted-mode-bg";
    const call = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
      ctx,
    );
    expect(call).toBeUndefined();
    const delegation = h.registry.delegations.list().at(-1);
    if (delegation === undefined) throw new Error("expected delegation");
    const child = h.registry.workspaces.get(delegation.childWorkspaceId ?? "");
    if (child === null) throw new Error("expected child workspace");

    const ack = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callId,
        input,
        content: [{ type: "text", text: "Started in background." }],
        details: { gentleAgents: { taskId: "native-bg", mode: "background", status: "running" } },
        isError: false,
      },
      ctx,
    );
    expect(blockText(ack)).toContain(`isolated worktree: ${child.path}`);
  });

  it("does not add the background worktree note to an explicit synchronous task launch", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const launched = await launch("worker", "explicit-sync");
    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "explicit-sync",
        input: launched.input,
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "native-sync", mode: "task", status: "completed" } },
        isError: false,
      },
      ctx,
    );
    expect(blockText(result)).not.toContain("isolated worktree:");
  });

  it("attaches the native task id on tool_result launch ack and retains on message_end", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const toolCallId = "launch-bg";
    const bgInput: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      mode: "background",
    };
    const call = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId, input: bgInput },
      ctx,
    );
    expect(call).toBeUndefined();
    const bgDelegation = h.registry.delegations.list().at(-1);
    if (bgDelegation === undefined) throw new Error("expected delegation");
    const bgChild = h.registry.workspaces.get(bgDelegation.childWorkspaceId ?? "");
    if (bgChild === null) throw new Error("expected child");

    const ack = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId,
        input: bgInput,
        content: [{ type: "text", text: "Started in background." }],
        details: { gentleAgents: { taskId: "task-bg-1", status: "running" } },
        isError: false,
      },
      ctx,
    );
    expect(blockText(ack)).toContain(`isolated worktree: ${bgChild.path}`);
    expect(h.registry.delegations.get(bgDelegation.id)?.taskId).toBe("task-bg-1");
    expect(h.registry.delegations.get(bgDelegation.id)?.executionStatus).toBe("running");
    expect(h.registry.integrations.listForWorkspace(bgChild.id)).toHaveLength(0);

    await writeFileAt(bgChild.path, "src.ts", "background worker edit\n");
    const beforeIntegration = pi.sentMessages.length;
    const result = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Subagent worker finished.",
          display: true,
          timestamp: 1_700_000_000_100,
          details: { gentleAgents: { taskId: "task-bg-1", status: "completed" } },
        },
      },
      ctx,
    );

    expect(result).toMatchObject({
      message: {
        content: "Subagent worker finished.",
        details: { "pi-workspaces.integrationDelivered": true },
      },
    });
    const content = integrationMessageSince(beforeIntegration);
    expect(content).toContain(bgChild.path);
    expect(content).toContain(`isolated worktree ${bgChild.path}`);
    expect(content).not.toContain("candidate_changes(");
    expect(content).not.toContain("inspect");
    expect(h.registry.delegations.get(bgDelegation.id)?.taskId).toBe("task-bg-1");
    expect(h.registry.delegations.get(bgDelegation.id)?.executionStatus).toBe("succeeded");
    const integrations = h.registry.integrations.listForWorkspace(bgChild.id);
    expect(integrations).toHaveLength(1);
    expect(content).toContain(integrations[0]?.id ?? "missing integration id");
  });

  it("ignores a background message_end without a prior task id", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const launched = await launch("worker");
    await writeFileAt(launched.childPath, "src.ts", "message-only edit\n");

    const result = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Subagent worker finished.",
          display: true,
          timestamp: 1_700_000_000_200,
          details: { gentleAgents: { status: "completed" } },
        },
      },
      ctx,
    );

    expect(result).toBeUndefined();
    expect(h.registry.delegations.get(launched.delegationId)?.taskId).toBeNull();
    expect(h.registry.delegations.get(launched.delegationId)?.executionStatus).toBe("queued");
    expect(h.registry.integrations.listForWorkspace(launched.childId)).toHaveLength(0);
  });

  it("does not let an unrelated explore completion claim a pending worker delegation", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const toolCallId = "launch-explore-guard";
    const bgInput: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      mode: "background",
    };
    const call = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId, input: bgInput },
      ctx,
    );
    expect(call).toBeUndefined();
    const delegation = h.registry.delegations.list().at(-1);
    if (delegation === undefined) throw new Error("expected delegation");
    const child = h.registry.workspaces.get(delegation.childWorkspaceId ?? "");
    if (child === null) throw new Error("expected child workspace");
    await writeFileAt(child.path, "src.ts", "worker draft\n");

    const result = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Explore finished.",
          display: true,
          timestamp: 1_700_000_000_900,
          details: {
            gentleAgents: {
              taskId: "explore-1",
              agent: "gentle-ai-explore",
              mode: "background",
              status: "completed",
            },
          },
        },
      },
      ctx,
    );

    expect(result).toBeUndefined();
    const after = h.registry.delegations.get(delegation.id);
    expect(after?.taskId).toBeNull();
    expect(after?.executionStatus).toBe("queued");
    expect(h.registry.integrations.listForWorkspace(child.id)).toHaveLength(0);
    expect(existsSync(child.path)).toBe(true);
    expect(await git(h.repo, ["worktree", "list", "--porcelain"])).toContain(child.path);
    expect(await readFile(join(child.path, "src.ts"), "utf8")).toBe("worker draft\n");
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("base source\n");
  });
});

describe("admission-rejected delegation", () => {
  async function assertRolledBack(launched: LaunchResult): Promise<void> {
    expect(existsSync(launched.childPath)).toBe(false);
    expect(await git(h.repo, ["worktree", "list", "--porcelain"])).not.toContain(
      launched.childPath,
    );
    expect(h.registry.workspaces.get(launched.childId)).toBeNull();
    expect(h.registry.workspaces.list({ kind: "worker" })).toHaveLength(0);
    expect(h.registry.delegations.get(launched.delegationId)).toBeNull();
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.integrations.listForWorkspace(launched.childId)).toHaveLength(0);
    expect(
      await tryGit(h.repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        childSnapshotRef(launched.childId),
      ]),
    ).toBeNull();
  }

  it("leaves no new registrations when admission rejects a primary launch", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/rejected-primary"]);
    await start(h.repo);
    const before = h.registry.workspaces.list();
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };
    const callId = "primary-rejected";
    const call = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
      ctx,
    );
    expect(call).toBeUndefined();
    const child = h.registry.workspaces.list({ provenance: "delegated" })[0];
    if (child === undefined) throw new Error("expected child workspace");
    expect(h.registry.workspaces.list()).not.toEqual(before);

    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callId,
        input,
        content: [
          { type: "text", text: "admission rejected: task lacks ## Allowed edit surfaces" },
        ],
        details: {},
        isError: true,
      },
      ctx,
    );

    expect(existsSync(child.path)).toBe(false);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(before);
  });

  it("rolls back the child worktree and rows when tool_result reports admission rejection", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const launched = await launch("worker", "rejected-tool-result");
    expect(existsSync(launched.childPath)).toBe(true);
    expect(h.registry.delegations.get(launched.delegationId)?.executionStatus).toBe("queued");

    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "rejected-tool-result",
        input: launched.input,
        content: [
          { type: "text", text: "admission rejected: task lacks ## Allowed edit surfaces" },
        ],
        isError: true,
      },
      ctx,
    );

    expect(result).toBeUndefined();
    await assertRolledBack(launched);
  });

  it("rolls back when the call never executes and tool_execution_end reports an error", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const launched = await launch("worker", "rejected-never-ran");
    expect(existsSync(launched.childPath)).toBe(true);

    await pi.fire(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolCallId: "rejected-never-ran",
        toolName: RUN_TOOL,
        isError: true,
        result: { content: [{ type: "text", text: "blocked before execution" }], details: {} },
      },
      ctx,
    );

    await assertRolledBack(launched);
  });

  it("keeps the shared primary root registration until the last pending launch rolls back", async () => {
    await git(h.repo, ["checkout", "-q", "-b", "feature/shared-root"]);
    await start(h.repo);
    const before = h.registry.workspaces.list();
    const inputA: Record<string, unknown> = { agent: "worker", task: "implement" };
    const inputB: Record<string, unknown> = { agent: "worker", task: "implement" };
    const callA = "shared-root-a";
    const callB = "shared-root-b";

    expect(
      await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: RUN_TOOL, toolCallId: callA, input: inputA },
        ctx,
      ),
    ).toBeUndefined();
    expect(
      await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: RUN_TOOL, toolCallId: callB, input: inputB },
        ctx,
      ),
    ).toBeUndefined();

    const roots = h.registry.workspaces
      .list({ kind: "root" })
      .filter((workspace) => workspace.path === h.repo);
    expect(roots).toHaveLength(1);
    const root = roots[0];
    if (root === undefined) throw new Error("expected shared primary root registration");
    const children = h.registry.workspaces.list({ provenance: "delegated" });
    expect(children).toHaveLength(2);
    const delegationsA = h.registry.delegations.list({ parentWorkspaceId: root.id });
    expect(delegationsA).toHaveLength(2);
    const delegationA = delegationsA[0];
    const delegationB = delegationsA[1];
    if (delegationA === undefined || delegationB === undefined) {
      throw new Error("expected two pending delegations");
    }
    const childA = h.registry.workspaces.get(delegationA.childWorkspaceId ?? "");
    const childB = h.registry.workspaces.get(delegationB.childWorkspaceId ?? "");
    if (childA === null || childB === null) throw new Error("expected two child workspaces");

    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callA,
        input: inputA,
        content: [
          { type: "text", text: "admission rejected: task lacks ## Allowed edit surfaces" },
        ],
        details: {},
        isError: true,
      },
      ctx,
    );

    expect(existsSync(childA.path)).toBe(false);
    expect(h.registry.workspaces.get(root.id)).not.toBeNull();
    const pendingB = h.registry.delegations.get(delegationB.id);
    expect(pendingB?.executionStatus).toBe("queued");
    expect(existsSync(childB.path)).toBe(true);

    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: callB,
        input: inputB,
        content: [
          { type: "text", text: "admission rejected: task lacks ## Allowed edit surfaces" },
        ],
        details: {},
        isError: true,
      },
      ctx,
    );

    expect(existsSync(childB.path)).toBe(false);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(before);
  });
});

describe("stale panel-key wording", () => {
  it("names no removed panel key in blocking messages", async () => {
    const { evaluateWriteGuard } = await import("../../lib/guard.ts");
    const { blockedWritesMessage, missingNotice, unmanagedNotice } = await import(
      "../../lib/runtime.ts"
    );
    const texts = [
      NO_MANAGED_WORKSPACE_REASON,
      blockedWritesMessage("ws", null),
      missingNotice({ kind: "missing", workspace: null, path: "/gone", reasons: [] }).message,
      unmanagedNotice("/elsewhere", null).message,
      evaluateWriteGuard({
        enabled: true,
        toolName: "edit",
        binding: { kind: "managed", workspace: { id: "w" } as WorkspaceRecord },
        hasLease: false,
      })?.reason ?? "",
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/press N\b/);
      expect(text).not.toMatch(/with N\b/);
    }
  });
});

import { chmod, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../../src/core/config.ts";
import {
  collectDiagnostics,
  type DiagnosticsDeps,
  renderDiagnostics,
} from "../../src/core/diagnostics/index.ts";
import { captureChangeset, captureSnapshot } from "../../src/core/git/index.ts";
import {
  hookEnvironment,
  hookPayload,
  OUTPUT_TRUNCATION_MARKER,
  runHooks,
} from "../../src/core/hooks/index.ts";
import { ProvisionError, provisionWorkspace } from "../../src/core/provision/index.ts";
import type { JournalEntry, RepositoryRecord, WorkspaceRecord } from "../../src/core/types.ts";
import { git, writeFileAt } from "../core/git/helpers.ts";
import { createFixtureHarness } from "./index.ts";

/**
 * The sentinel stands in for a credential. It is an obvious dummy, never a real value, and every
 * test asserts it cannot reach an error, a log, a hook environment, a manifest or a captured tree.
 */
const DUMMY = "PI_TEST_DUMMY_VALUE_do_not_use";

/** A `.env`-shaped file: one variable reuses an extension-owned name to catch an accidental import. */
const ENV_CONTENT = `PI_WORKSPACE_HOOK_NAME=${DUMMY}\nPI_TEST_API_TOKEN=${DUMMY}\n`;

const harness = createFixtureHarness();

afterEach(async () => {
  await harness.cleanup();
});

async function provisionedWorkspace(): Promise<{
  source: string;
  workspace: string;
  result: Awaited<ReturnType<typeof provisionWorkspace>>;
}> {
  const source = await harness.tempDir("pi-ws-leak-source-");
  const workspace = await harness.tempDir("pi-ws-leak-workspace-");
  await writeFileAt(source, ".env", ENV_CONTENT);
  await chmod(join(source, ".env"), 0o600);
  const result = await provisionWorkspace({
    sourcePath: source,
    workspacePath: workspace,
    allowlist: [".env"],
  });
  return { source, workspace, result };
}

const HOOK_SCRIPT = `
const fs = require("node:fs");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.startsWith("PI_WORKSPACE_")),
  );
  fs.writeFileSync("hook-log.jsonl", JSON.stringify({ environment, stdin: input }));
  process.stdout.write("LEAK-MARKER-START" + "x".repeat(4096) + "LEAK-MARKER-END");
});
`;

describe("provisioning never leaks allowlisted local configuration", () => {
  it("keeps mode 0600 and the content out of errors, hook payloads and the manifest", async () => {
    const { source, workspace, result } = await provisionedWorkspace();

    const copied = join(workspace, ".env");
    expect((await stat(copied)).mode & 0o777).toBe(0o600);
    expect(await readFile(copied, "utf8")).toBe(ENV_CONTENT);
    expect(result.manifest).toEqual([
      { strategy: "copy", path: ".env", bytes: Buffer.byteLength(ENV_CONTENT) },
    ]);
    expect(JSON.stringify(result.manifest)).not.toContain(DUMMY);

    // A rejected entry names the entry and the reason, never the file it could have copied.
    const rejection = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await harness.tempDir("pi-ws-leak-rejected-"),
      allowlist: [".env", "../outside.env"],
    }).catch((thrown: unknown) => thrown);
    expect(rejection).toBeInstanceOf(ProvisionError);
    const error = rejection as ProvisionError;
    expect(error.entry).toBe("../outside.env");
    expect(
      JSON.stringify({ message: error.message, entry: error.entry, reasons: error.reasons }),
    ).not.toContain(DUMMY);

    // The hook payload and the environment the extension sets carry identifiers and paths only.
    const context = {
      role: "worker" as const,
      repositoryId: "repo-1",
      workspacePath: workspace,
      workspaceId: "ws-child",
      parentWorkspaceId: "ws-parent",
    };
    expect(hookPayload("before_agent_start", context)).not.toContain(DUMMY);
    expect(Object.values(hookEnvironment("before_agent_start", context)).join("\n")).not.toContain(
      DUMMY,
    );
  });
});

describe("hook execution never leaks allowlisted local configuration", () => {
  it("sets only its documented environment keys and truncates bounded output", async () => {
    const { workspace } = await provisionedWorkspace();
    const scriptDir = await harness.tempDir("pi-ws-leak-hook-");
    await writeFileAt(scriptDir, "hook.cjs", HOOK_SCRIPT);
    const command = `node ${JSON.stringify(join(scriptDir, "hook.cjs"))}`;

    const executions = await runHooks(
      "before_agent_start",
      {
        role: "worker",
        repositoryId: "repo-1",
        workspacePath: workspace,
        workspaceId: "ws-child",
        trusted: true,
      },
      [{ command }],
      { maxOutputBytes: 128, timeoutMs: 10_000 },
    );

    const execution = executions[0];
    expect(execution?.exitCode).toBe(0);
    expect(execution?.stdout).toContain("LEAK-MARKER-START");
    expect(execution?.stdout).not.toContain("LEAK-MARKER-END");
    expect(execution?.stdout.endsWith(OUTPUT_TRUNCATION_MARKER)).toBe(true);

    const log = await readFile(join(workspace, "hook-log.jsonl"), "utf8");
    expect(log).not.toContain(DUMMY);
    const parsed = JSON.parse(log) as {
      environment: Record<string, string>;
      stdin: string;
    };
    expect(Object.keys(parsed.environment).sort()).toEqual([
      "PI_WORKSPACE_HOOK_NAME",
      "PI_WORKSPACE_ID",
      "PI_WORKSPACE_PATH",
      "PI_WORKSPACE_REPOSITORY_ID",
      "PI_WORKSPACE_ROLE",
      "PI_WORKSPACE_TRUSTED",
    ]);
    expect(parsed.environment.PI_WORKSPACE_HOOK_NAME).toBe("before_agent_start");
    expect(Object.values(parsed.environment).join("\n")).not.toContain(DUMMY);
    expect(parsed.stdin).not.toContain(DUMMY);
  });
});

describe("diagnostics never leak file contents, journal payloads or environment values", () => {
  function deps(): DiagnosticsDeps {
    const repository: RepositoryRecord = {
      id: "repo-1",
      commonDir: "/fixtures/repo/.git",
      primaryPath: "/fixtures/repo",
      createdAt: 1_700_000_000_000,
    };
    const workspace: WorkspaceRecord = {
      id: "ws-child",
      repositoryId: "repo-1",
      kind: "worker",
      provenance: "delegated",
      lifecycle: "active",
      creationState: "created",
      displayName: "worker",
      namingSource: "provisional",
      path: "/fixtures/repo-worktrees/worker-1",
      previousPaths: [],
      branch: "workspace/worker",
      baseRevision: "aaa111",
      recoveryRevision: null,
      gitAdminDir: "/fixtures/repo/.git/worktrees/worker-1",
      primaryOdd: null,
      associatedOdds: [],
      activeOdd: null,
      parentWorkspaceId: "ws-root",
      pendingMove: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_000_000,
    };
    const journal: JournalEntry = {
      id: 7,
      scope: "workspace:ws-child",
      operation: "workspace_create",
      // A payload that already contains a secret must still never be rendered.
      payload: { token: DUMMY, contents: ENV_CONTENT },
      state: "started",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    return {
      config: {
        ...structuredClone(defaultConfig),
        provisioning: { allowlist: [".env"], nodeModules: "private" },
      },
      adapter: { name: "gentle-shell", version: "5.3.0", discovery: null },
      repository,
      stateDir: "/tmp/pi-ws-state",
      registryPath: "/tmp/pi-ws-state/registry.db",
      session: { id: "sess-1", cwd: workspace.path, workspaceId: workspace.id },
      workspaces: [workspace],
      lease: null,
      delegations: [],
      journal: [journal],
      pathExists: () => true,
    };
  }

  it("reports the allowlist path but no value or file content from it", () => {
    const report = collectDiagnostics(deps());
    const lines = renderDiagnostics(report);
    const rendered = lines.join("\n");

    expect(lines).toContain("config.provisioning.allowlist: .env");
    expect(rendered).not.toContain(DUMMY);
    expect(rendered).not.toContain("PI_TEST_API_TOKEN");
    expect(JSON.stringify(report)).not.toContain(DUMMY);
    expect(JSON.stringify(report)).not.toContain("PI_TEST_API_TOKEN");
    expect(rendered).toContain(
      "journal: #7 workspace:ws-child/workspace_create state=started recovery=confirm or clean up the interrupted provisional workspace",
    );
  });
});

describe("captured trees never contain ignored secrets that are not allowlisted", () => {
  it("omits an ignored .env-shaped file from the snapshot tree", async () => {
    const fixture = await harness.repository({ layout: "flat" });
    await writeFileAt(fixture.repo, "dist/.env", ENV_CONTENT);

    const snapshot = await captureSnapshot(fixture.repo, { snapshotId: "leak-snapshot" });
    const tree = await git(fixture.repo, ["ls-tree", "-r", "--name-only", snapshot.commitHash]);
    const paths = tree.split("\n").filter((path) => path !== "");

    expect(paths).toContain("README.md");
    expect(paths).not.toContain("dist/.env");
    expect(paths.some((path) => path.endsWith(".env"))).toBe(false);
  });

  it("omits an ignored .env-shaped file from a changeset and its manifest", async () => {
    const fixture = await harness.repository({ layout: "flat" });
    await writeFileAt(fixture.repo, "dist/.env", ENV_CONTENT);
    const baseTree = (
      await git(fixture.repo, ["rev-parse", `${fixture.baseRevision}^{tree}`])
    ).trim();
    await writeFileAt(fixture.repo, "src/index.ts", "export const index = 2;\n");

    const changeset = await captureChangeset(fixture.repo, baseTree, {
      changesetId: "leak-changeset",
    });

    expect(changeset.changes.map((change) => change.path)).toEqual(["src/index.ts"]);
    expect(JSON.stringify(changeset)).not.toContain(DUMMY);
    const tree = await git(fixture.repo, [
      "ls-tree",
      "-r",
      "--name-only",
      changeset.resultCommitHash,
    ]);
    expect(tree.split("\n")).not.toContain("dist/.env");
  });
});

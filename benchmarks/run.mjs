#!/usr/bin/env node
/**
 * Deterministic benchmark harness for PRD section 13.
 *
 * It measures only the parts of the product that have a deterministic outcome: provisioning a
 * workspace, capturing a snapshot, capturing a changeset, reconciling it into the parent, the
 * cleanup preview and the disk usage of one workspace. Stochastic agent runs (model latency,
 * token overhead, task success) are out of scope and no universal parallel speedup is claimed.
 *
 * Every fixture lives in a fresh system temp directory that is removed before the process exits;
 * nothing is written inside the project checkout. Run it with `npm run bench`.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { measureWorkspaceBytes, previewCleanup } from "../src/core/cleanup/index.ts";
import { defaultConfig } from "../src/core/config.ts";
import { captureChangeset, captureSnapshot } from "../src/core/git/index.ts";
import { createRootWorkspace } from "../src/core/lifecycle/index.ts";
import { integrateChangeset } from "../src/core/reconcile/index.ts";
import { openRegistry } from "../src/core/registry/index.ts";

const execFileAsync = promisify(execFile);

/** Samples per metric. Percentiles are computed over exactly this many observations. */
const SAMPLES = 10;
/** Tracked files in the fixture repository. */
const FIXTURE_FILES = 300;
/** Files each simulated worker adds to its changeset. */
const CHANGESET_FILES = 3;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

/** Minimal Git runner: the benchmark never imports the test tree. */
async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  return stdout;
}

async function createFixtureRepository(root) {
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "bench@example.test"]);
  await git(repo, ["config", "user.name", "bench"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");

  for (let index = 0; index < FIXTURE_FILES; index += 1) {
    const directory = join(repo, "src", `module-${index % 10}`);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, `file-${index}.ts`),
      `export const value${index} = ${index};\n`,
    );
  }
  // One base file per sample, so no sample's delta can overlap another's.
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const directory = join(repo, "bench", `sample-${sample}`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "base.txt"), "base\n");
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "benchmark fixture"]);
  return repo;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Nearest-rank percentile: index ceil(p * n) - 1 of the sorted samples. */
function percentile(values, p) {
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1] ?? 0;
}

async function runSample({ repo, registry, config, stateDir, index }) {
  const timings = {};

  let started = performance.now();
  const workspace = await createRootWorkspace({
    repoPath: repo,
    registry,
    config,
    lockDir: stateDir,
    name: `bench-${index}`,
  });
  timings.provisioning = performance.now() - started;

  started = performance.now();
  const snapshot = await captureSnapshot(workspace.path, { snapshotId: `bench-snapshot-${index}` });
  timings.snapshot = performance.now() - started;
  const snapshotRecord = registry.snapshots.create({
    workspaceId: workspace.id,
    treeHash: snapshot.treeHash,
    commitHash: snapshot.commitHash,
    headRevision: snapshot.headRevision,
  });

  const sampleDirectory = join(workspace.path, "bench", `sample-${index}`);
  for (let file = 0; file < CHANGESET_FILES; file += 1) {
    await writeFile(
      join(sampleDirectory, `added-${file}.ts`),
      `export const added${file} = ${file};\n`,
    );
  }
  await writeFile(join(sampleDirectory, "base.txt"), "worker change\n");

  started = performance.now();
  const captured = await captureChangeset(workspace.path, snapshot.treeHash, {
    changesetId: `bench-changeset-${index}`,
  });
  timings.changeset = performance.now() - started;

  started = performance.now();
  const integrated = await integrateChangeset({
    repoPath: repo,
    parentWorkspaceId: workspace.id,
    changeset: {
      workspacePath: workspace.path,
      role: "worker",
      baseTreeHash: snapshot.treeHash,
      resultTreeHash: captured.resultTreeHash,
      baseRevision: workspace.baseRevision,
      changes: captured.changes,
      snapshotId: snapshotRecord.id,
    },
    registry,
    config,
    stateDir,
  });
  timings.reconciliation = performance.now() - started;
  if (!integrated.applied) {
    throw new Error(`reconciliation of sample ${index} failed: ${String(integrated.failure)}`);
  }

  started = performance.now();
  const preview = await previewCleanup({
    registry,
    config,
    lockDir: stateDir,
    scope: "project",
    repoPath: repo,
  });
  timings.preview = performance.now() - started;
  const group = preview.groups[0];
  if (group === undefined) throw new Error("expected one repository group in the cleanup preview");
  const candidates = group.workspaces.length;

  started = performance.now();
  const bytes = await measureWorkspaceBytes(workspace.path);
  timings.diskMillis = performance.now() - started;
  if (bytes === null) throw new Error(`could not measure workspace ${workspace.path}`);
  timings.diskBytes = bytes;

  return { timings, candidates, changes: captured.changes.length };
}

function formatMs(value) {
  return value.toFixed(2);
}

function formatKiB(value) {
  return (value / 1024).toFixed(1);
}

function tableRow(metric, samples, values, format, unit) {
  return `| ${metric} | ${samples} | ${format(median(values))} | ${format(percentile(values, 0.95))} | ${unit} |`;
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "pi-ws-bench-"));
  let registry = null;
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    const repo = await createFixtureRepository(root);
    const config = defaultConfig;
    registry = openRegistry(join(stateDir, "registry.db"));

    const samples = [];
    for (let index = 0; index < SAMPLES; index += 1) {
      samples.push(await runSample({ repo, registry, config, stateDir, index }));
    }

    const metric = (name) => samples.map((sample) => sample.timings[name]);
    const diskBytes = metric("diskBytes");
    const candidates = samples.map((sample) => sample.candidates);
    const changes = samples[0]?.changes ?? 0;

    const lines = [
      "# pi-workspaces deterministic benchmarks",
      "",
      "| Metric | Samples | Median | p95 | Unit |",
      "|---|---|---|---|---|",
      tableRow("workspace provisioning", SAMPLES, metric("provisioning"), formatMs, "ms"),
      tableRow("snapshot capture", SAMPLES, metric("snapshot"), formatMs, "ms"),
      tableRow("changeset capture", SAMPLES, metric("changeset"), formatMs, "ms"),
      tableRow("reconciliation", SAMPLES, metric("reconciliation"), formatMs, "ms"),
      tableRow("cleanup preview", SAMPLES, metric("preview"), formatMs, "ms"),
      tableRow("disk usage per workspace", SAMPLES, diskBytes, formatKiB, "KiB"),
      "",
      "## Context",
      "",
      `- fixture repository: ${FIXTURE_FILES} tracked files, generated and removed under a system temp directory`,
      `- changeset per sample: ${changes} changed paths (${CHANGESET_FILES} added, 1 modified)`,
      `- registered root workspaces when the cleanup preview ran: ${Math.min(...candidates)}..${Math.max(...candidates)}`,
      "- p95: nearest-rank percentile over the samples (with 10 samples it is the slowest observation)",
      `- runtime: node ${process.version} on ${process.platform}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  } finally {
    registry?.close();
    await rm(root, { recursive: true, force: true });
  }
}

await main();

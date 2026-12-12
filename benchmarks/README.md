# Benchmarks

`benchmarks/run.mjs` is the deterministic benchmark harness for PRD section 13. It runs the parts
of the product whose outcome is reproducible and prints one Markdown table to stdout.

## What it measures

| Metric                   | What the sample does                                                      |
| ------------------------ | ------------------------------------------------------------------------- |
| workspace provisioning   | creates a managed root worktree from the fixture repository's `HEAD`      |
| snapshot capture         | captures the workspace content into a tree and a private ref              |
| changeset capture        | captures a worker delta (added and modified files) against the snapshot   |
| reconciliation           | three-way merges the changeset into the parent and stages the result      |
| cleanup preview          | enumerates the registered root workspaces and plans the scoped cleanup    |
| disk usage per workspace | measures the reclaimable bytes of one workspace (Git admin data excluded) |

Each sample runs against a generated fixture repository of 300 tracked files created under a fresh
system temp directory. One worker changeset per sample adds three files and modifies one, and each
sample only touches its own paths, so samples cannot overlap or conflict. The whole fixture —
repository, registry, lock files and worktrees — is removed before the process exits. Nothing is
written inside the project checkout.

The table reports the sample count, the median and the p95 of each metric. The p95 uses the
nearest-rank definition, so with the default ten samples it is the slowest observation. The context
block below the table prints the fixture size, the changed-path count per changeset, the number of
registered workspaces the cleanup preview ran against and the Node version.

## What it does not measure

- **Stochastic agent runs are out of scope.** Model latency, token overhead, task success rate,
  conflict-detection precision, semantic test pass rate and time-to-verified-outcome depend on the
  model, the task and the runtime and are not reproducible, so this harness does not report them.
- **No universal parallel speedup is claimed.** The harness compares an operation against itself, not
  a parallel run against a sequential one. Any speedup claim needs the stochastic comparison the
  PRD describes (identical tasks, pinned models, randomized order, repeated runs) and that is not
  what this harness does.

## Running it

```bash
npm run bench
```

The command exits non-zero when a sample cannot be completed (for example when a reconciliation is
not applied), so it can gate a release run. The numbers depend on the machine: compare runs on the
same host, and treat cross-machine differences as noise.

## Interpretation notes

- The cleanup preview sample grows with the number of registered root workspaces (the context block
  prints the observed range), because the preview measures every candidate it plans.
- Provisioning includes the Git worktree creation and the registry write, so it is the only metric
  that pays for the durable records.
- Disk usage is a measurement of the fixture, not a projection: a workspace with dependencies or
  generated build output reports a correspondingly larger number.

/**
 * Test helpers for chained-PR orchestration: real git in temp directories
 * plus a fake `gh` runner. The fake records every call, creates PR records
 * for `gh pr create` / `gh stack submit`, serves `gh stack view --json`,
 * labels and issue views, and can be configured to fail specific steps
 * (stack exit 9/3, failed `--open` submit, failing label edits).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChainRunner,
  defaultChainRunner,
  type RunResult,
} from "../../../lib/chained-pr/runner.ts";

export interface GhCall {
  tool: "git" | "gh";
  args: string[];
  cwd: string;
}

export interface FakePr {
  number: number;
  branch: string;
  base: string;
  title: string;
  draft: boolean;
  body: string;
  labels: string[];
}

export interface FakeGhOptions {
  defaultBranch?: string;
  nameWithOwner?: string;
  labels?: string[];
  issueLabels?: string[];
  /** Exit code returned by every `gh stack submit` (e.g. 9, 3). */
  submitCode?: number;
  /** Exit code returned by `gh stack init`. */
  initCode?: number;
  /** First `--open` submit fails (no PRs created); a draft retry succeeds. */
  failOpenOnce?: boolean;
  /** PR numbers whose `--add-label` edit fails. */
  labelEditFailPrNumbers?: ReadonlySet<number>;
  /** PR numbers whose `--body-file` edit fails. */
  bodyEditFailPrNumbers?: ReadonlySet<number>;
  nextPrNumber?: number;
}

interface PresetStackBranch {
  name: string;
  head?: string | undefined;
  base?: string | undefined;
  prNumber?: number | undefined;
}

export interface PresetStack {
  trunk: string;
  branches: PresetStackBranch[];
}

export class FakeGhRunner implements ChainRunner {
  calls: GhCall[] = [];
  prs = new Map<number, FakePr>();
  prByBranch = new Map<string, FakePr>();
  bodies = new Map<number, string>();
  stack: PresetStack | null = null;
  #openSubmitFailed = false;
  #nextPr: number;

  constructor(
    private readonly options: FakeGhOptions = {},
    presetStack?: PresetStack,
    presetPrs: FakePr[] = [],
  ) {
    this.#nextPr = options.nextPrNumber ?? 101;
    if (presetStack) this.stack = presetStack;
    for (const pr of presetPrs) {
      this.prs.set(pr.number, pr);
      this.prByBranch.set(pr.branch, pr);
      this.bodies.set(pr.number, pr.body);
      if (pr.number >= this.#nextPr) this.#nextPr = pr.number + 1;
    }
  }

  git(args: readonly string[], cwd: string, env?: Record<string, string>): Promise<RunResult> {
    this.calls.push({ tool: "git", args: [...args], cwd });
    return defaultChainRunner.git(args, cwd, env);
  }

  ghCalls(): string[][] {
    return this.calls.filter((c) => c.tool === "gh").map((c) => c.args);
  }

  callsWith(prefix: string[]): GhCall[] {
    return this.calls.filter((c) => c.tool === "gh" && prefix.every((p, i) => c.args[i] === p));
  }

  #allocatePr(branch: string, base: string, title: string, draft: boolean, body = ""): FakePr {
    const existing = this.prByBranch.get(branch);
    if (existing) return existing;
    const number = this.#nextPr++;
    const pr: FakePr = { number, branch, base, title, draft, body, labels: [] };
    this.prs.set(number, pr);
    this.prByBranch.set(branch, pr);
    this.bodies.set(number, body);
    return pr;
  }

  #flag(args: readonly string[], name: string): string | undefined {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  }

  #has(args: readonly string[], name: string): boolean {
    return args.includes(name);
  }

  async #stackViewJson(cwd: string): Promise<RunResult> {
    if (!this.stack) {
      return { stdout: "", stderr: "current branch is not part of a stack", code: 2 };
    }
    const current = await defaultChainRunner.git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    const currentBranch = current.stdout.trim();
    const branches = [];
    for (const b of this.stack.branches) {
      const pr = this.prByBranch.get(b.name);
      branches.push({
        name: b.name,
        head: b.head ?? "",
        base: b.base ?? "",
        isCurrent: b.name === currentBranch,
        isMerged: false,
        isQueued: false,
        needsRebase: false,
        ...(pr
          ? {
              pr: {
                number: pr.number,
                url: `https://example.test/pull/${pr.number}`,
                state: "OPEN",
              },
            }
          : {}),
      });
    }
    return {
      stdout: JSON.stringify({ trunk: this.stack.trunk, currentBranch, branches }),
      stderr: "",
      code: 0,
    };
  }

  async gh(args: readonly string[], cwd: string): Promise<RunResult> {
    this.calls.push({ tool: "gh", args: [...args], cwd });
    const a = [...args];
    const ok = (stdout: string): RunResult => ({ stdout, stderr: "", code: 0 });
    const fail = (code: number, stderr: string): RunResult => ({ stdout: "", stderr, code });

    if (a[0] === "repo" && a[1] === "view") {
      return ok(
        JSON.stringify({
          defaultBranchRef: { name: this.options.defaultBranch ?? "main" },
          nameWithOwner: this.options.nameWithOwner ?? "owner/repo",
        }),
      );
    }
    if (a[0] === "label" && a[1] === "list") {
      const names = this.options.labels ?? ["type:feature", "feature", "feat", "bug", "docs"];
      return ok(JSON.stringify(names.map((name) => ({ name }))));
    }
    if (a[0] === "issue" && a[1] === "view") {
      const labels = this.options.issueLabels ?? [];
      return ok(JSON.stringify({ labels: labels.map((name) => ({ name })) }));
    }
    if (a[0] === "pr" && a[1] === "create") {
      const base = this.#flag(a, "--base") ?? "";
      const head = this.#flag(a, "--head") ?? "";
      // Emulate GitHub: a PR needs at least one commit ahead of its base.
      // Only enforce when both refs resolve in the fixture repo's git state.
      if (base && head) {
        const baseRes = await defaultChainRunner.git(
          ["rev-parse", "--verify", `${base}^{commit}`],
          cwd,
        );
        const headRes = await defaultChainRunner.git(
          ["rev-parse", "--verify", `${head}^{commit}`],
          cwd,
        );
        if (baseRes.code === 0 && headRes.code === 0) {
          const countRes = await defaultChainRunner.git(
            ["rev-list", "--count", `${base}..${head}`],
            cwd,
          );
          if (countRes.code === 0 && countRes.stdout.trim() === "0") {
            return fail(1, `No commits between ${base} and ${head} (createPullRequest)`);
          }
        }
      }
      const bodyFile = this.#flag(a, "--body-file");
      const { readFileSync } = await import("node:fs");
      const createdBody =
        this.#flag(a, "--body") ?? (bodyFile ? readFileSync(bodyFile, "utf8") : "");
      const pr = this.#allocatePr(
        this.#flag(a, "--head") ?? "",
        this.#flag(a, "--base") ?? "",
        this.#flag(a, "--title") ?? "",
        this.#has(a, "--draft"),
        createdBody,
      );
      return ok(`https://example.test/owner/repo/pull/${pr.number}\n`);
    }
    if (a[0] === "pr" && a[1] === "edit") {
      const number = Number(a[2]);
      const pr = this.prs.get(number);
      const label = this.#flag(a, "--add-label");
      if (label !== undefined) {
        if (this.options.labelEditFailPrNumbers?.has(number)) {
          return fail(1, `failed to add label "${label}" to PR #${number}`);
        }
        pr?.labels.push(label);
        return ok("");
      }
      const bodyFile = this.#flag(a, "--body-file");
      if (bodyFile !== undefined) {
        if (this.options.bodyEditFailPrNumbers?.has(number)) {
          return fail(1, `failed to edit body of PR #${number}`);
        }
        const { readFileSync } = await import("node:fs");
        const body = readFileSync(bodyFile, "utf8");
        this.bodies.set(number, body);
        if (pr) pr.body = body;
        return ok("");
      }
      return fail(5, `unsupported pr edit args: ${a.join(" ")}`);
    }
    if (a[0] === "pr" && a[1] === "view") {
      const id = a[2] ?? "";
      const pr = /^\d+$/.test(id) ? this.prs.get(Number(id)) : this.prByBranch.get(id);
      if (!pr) return fail(1, `no PR found for "${id}"`);
      return ok(JSON.stringify({ number: pr.number, body: this.bodies.get(pr.number) ?? pr.body }));
    }
    if (a[0] === "stack" && a[1] === "init") {
      const initCode = this.options.initCode ?? 0;
      if (initCode !== 0) return fail(initCode, "stacked PRs are not available");
      const trunk = this.#flag(a, "--base") ?? "main";
      const branches = a.filter((arg, i) => i >= 2 && arg !== "--base" && a[i - 1] !== "--base");
      const resolved: PresetStackBranch[] = [];
      for (const name of branches) {
        const head = await defaultChainRunner.git(["rev-parse", name], cwd);
        resolved.push({ name, head: head.stdout.trim() });
      }
      this.stack = { trunk, branches: resolved };
      return ok("stack initialized\n");
    }
    if (a[0] === "stack" && a[1] === "submit") {
      if (this.options.failOpenOnce && this.#has(a, "--open") && !this.#openSubmitFailed) {
        this.#openSubmitFailed = true;
        return fail(1, "cannot mark PRs ready: insufficient permission");
      }
      const submitCode = this.options.submitCode ?? 0;
      if (submitCode !== 0) return fail(submitCode, "stack submit refused");
      if (!this.stack) return fail(2, "not in a stack");
      const draft = !this.#has(a, "--open");
      let base = this.stack.trunk;
      for (const b of this.stack.branches) {
        const pr = this.#allocatePr(b.name, base, b.name, draft);
        pr.draft = draft;
        base = b.name;
      }
      return ok("stack submitted\n");
    }
    if (a[0] === "stack" && a[1] === "view") {
      return this.#stackViewJson(cwd);
    }
    return fail(5, `fake gh: unsupported args: ${a.join(" ")}`);
  }
}

// --- real-git repo fixture -------------------------------------------------

const tempDirs: string[] = [];

export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

export interface TestRepo {
  dir: string;
  bareDir: string;
  baseSha: string;
}

export function commitFile(
  dir: string,
  path: string,
  content: string,
  message: string,
  body?: string,
): string {
  const full = join(dir, path);
  mkdirSync(join(dir, path.split("/").slice(0, -1).join("/")), { recursive: true });
  writeFileSync(full, content, "utf8");
  git(dir, "add", path);
  if (body !== undefined) {
    git(dir, "commit", "-m", message, "-m", body, "--quiet");
  } else {
    git(dir, "commit", "-m", message, "--quiet");
  }
  return git(dir, "rev-parse", "HEAD").trim();
}

/** Write and commit the repo PR template on the current branch (call before branching). */
export function writeRepoTemplate(dir: string, content: string): void {
  mkdirSync(join(dir, ".github"), { recursive: true });
  writeFileSync(join(dir, ".github", "PULL_REQUEST_TEMPLATE.md"), content, "utf8");
  git(dir, "add", ".github/PULL_REQUEST_TEMPLATE.md");
  git(dir, "commit", "-m", "docs: add PR template", "--quiet");
}

export interface MakeRepoOptions {
  /** Add a bare `origin` remote and push main (default true). */
  withOrigin?: boolean;
  /** Extra remote names to add (for ambiguity tests). */
  extraRemotes?: string[];
}

/** Repo with one base commit on `main`, checked-out branch left as given. */
export function makeRepo(options: MakeRepoOptions = {}): TestRepo {
  const dir = mkdtempSync(join(tmpdir(), "chained-pr-repo-"));
  tempDirs.push(dir);
  git(dir, "init", "-b", "main", "--quiet");
  git(dir, "config", "user.email", "test@example.test");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  commitFile(dir, "README.md", "# test\n", "chore: initial commit");
  const baseSha = git(dir, "rev-parse", "HEAD").trim();

  const bareDir = mkdtempSync(join(tmpdir(), "chained-pr-bare-"));
  tempDirs.push(bareDir);
  if (options.withOrigin ?? true) {
    git(bareDir, "init", "--bare", "--quiet");
    git(dir, "remote", "add", "origin", bareDir);
    git(dir, "push", "--quiet", "-u", "origin", "main");
  }
  for (const name of options.extraRemotes ?? []) {
    git(dir, "remote", "add", name, bareDir);
  }
  return { dir, bareDir, baseSha };
}

export interface SourceBranchSpec {
  branch?: string;
  /** [filename, message, content?, body?] per commit. */
  commits: [string, string, (string | undefined)?, string?][];
}

/** Create the source branch with the given commits; returns commit SHAs. */
export function makeSourceBranch(dir: string, spec: SourceBranchSpec): string[] {
  const branch = spec.branch ?? "feature/big-chain";
  git(dir, "checkout", "-b", branch, "--quiet");
  const shas: string[] = [];
  for (const [path, message, content, body] of spec.commits) {
    shas.push(commitFile(dir, path, content ?? `${message}\n`, message, body));
  }
  return shas;
}

export function branchSha(dir: string, branch: string): string {
  return git(dir, "rev-parse", branch).trim();
}

export function branchExists(dir: string, branch: string): boolean {
  try {
    git(dir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

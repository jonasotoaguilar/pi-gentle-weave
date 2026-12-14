import { runGit } from "./runner.ts";

/** The part of the workspace configuration that decides the default branch. */
export interface DefaultBranchConfig {
  naming?: { baseRef?: string | null } | null;
  baseRef?: string | null;
}

function configuredBaseRef(config: DefaultBranchConfig | string | null | undefined): string | null {
  if (typeof config === "string") return config.trim() === "" ? null : config;
  const configured = config?.naming?.baseRef ?? config?.baseRef ?? null;
  return configured !== null && configured.trim() !== "" ? configured : null;
}

/** The branch checked out at `repoPath`; null when HEAD is detached or unreadable. */
export async function checkedOutBranch(repoPath: string): Promise<string | null> {
  const head = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFailure: true,
  });
  if (head.code !== 0) return null;
  const name = head.stdout.trim();
  return name === "" || name === "HEAD" ? null : name;
}

/**
 * The principal branch of the repository as a plain local name: the resolution of
 * `defaultBranchRef` without a remote prefix, so it compares with `checkedOutBranch`.
 */
export async function principalBranchName(
  repoPath: string,
  config?: DefaultBranchConfig | null,
): Promise<string | null> {
  const ref = await defaultBranchRef(repoPath, config);
  if (ref === "HEAD") return null;
  const slash = ref.lastIndexOf("/");
  const name = slash < 0 ? ref : ref.slice(slash + 1);
  return name === "" ? null : name;
}

/**
 * The ref a new ODD workspace is born from, in order: the configured
 * `naming.baseRef` when set, the branch `refs/remotes/origin/HEAD` points to
 * (as `origin/<branch>`), local `main`, local `master`, then `HEAD`.
 *
 * Only reads are performed; existence probes that fail are skipped, so a
 * repository without any of the usual branches falls back to `HEAD`.
 */
export async function defaultBranchRef(
  repoPath: string,
  config?: DefaultBranchConfig | string | null,
): Promise<string> {
  const configured = configuredBaseRef(config);
  if (configured !== null) return configured;

  const originHead = await runGit(
    repoPath,
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    {
      allowFailure: true,
    },
  );
  if (originHead.code === 0) {
    const target = originHead.stdout.trim();
    if (target.startsWith("refs/remotes/")) return target.slice("refs/remotes/".length);
    if (target.startsWith("refs/heads/")) return target.slice("refs/heads/".length);
    if (target !== "") return target;
  }

  for (const candidate of ["main", "master"] as const) {
    const local = await runGit(
      repoPath,
      ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`],
      { allowFailure: true },
    );
    if (local.code === 0) return candidate;
  }

  return "HEAD";
}

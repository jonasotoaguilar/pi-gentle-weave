/**
 * Git `-c` overrides that neutralize commands named by repository-local config.
 *
 * `.git/config` in a checked-out repository can name a program for `core.fsmonitor`,
 * `core.hooksPath`, `core.pager` or `core.editor`; extension-run git calls must not execute
 * those programs on behalf of a repository the user has not deliberately run hooks in. These
 * options win over system, global and repository config for that invocation only.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Non-existent hooks directory with a per-process random suffix, so no planted directory at a
 * predictable name can supply hook executables.
 */
const NO_HOOKS_PATH = join(tmpdir(), `pi-gentle-weave-no-config-hooks-${randomUUID()}`);

export const GIT_SAFETY_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.pager=cat",
  "-c",
  "core.editor=true",
  "-c",
  `core.hooksPath=${NO_HOOKS_PATH}`,
];

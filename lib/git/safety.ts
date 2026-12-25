/**
 * Git `-c` overrides that neutralize commands named by repository-local config.
 *
 * `.git/config` in a checked-out repository can name a program for `core.fsmonitor`,
 * `core.hooksPath`, `core.pager` or `core.editor`; extension-run git calls must not execute
 * those programs on behalf of a repository the user has not deliberately run hooks in. These
 * options win over system, global and repository config for that invocation only.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Directory name that never exists, so every hooks path resolves to no executable. */
const NO_HOOKS_PATH = join(tmpdir(), "pi-gentle-weave-no-config-hooks");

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

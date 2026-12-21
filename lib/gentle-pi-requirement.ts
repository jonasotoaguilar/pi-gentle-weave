/**
 * Hard requirement gate for gentle-pi.
 *
 * pi-workspaces is built on gentle-pi: orchestration tools (`subagent_run`,
 * `subagent_continue`), the question/choice UI (`ask_user_question`,
 * `ask_user_choice`), the panel helpers (`gentle_design`, `gentle_guide`,
 * `gentle_todo`) and the Shell prompt surfaces all come from that package.
 * Loading without it would register commands and hooks that can never work,
 * so the extension's entry checks this first and, when gentle-pi is missing,
 * registers nothing at all and warns at session start with the install
 * command.
 *
 * The probe is read-only and order-independent: it looks at every signal the
 * host exposes before the extension itself wires anything — the loaded tool
 * inventory (tool source metadata and gentle-pi-only tool names), the slash
 * command inventory, the merged settings `packages` list, the `-e` /
 * `--extension` arguments the Gentle Shell launcher passes for its own copy
 * of the package (declared as name `gentle-pi` in its `package.json`) and, when
 * the runtime actions are still unbound (Pi binds them only after extensions
 * load, so every `get*` call throws during load), the `packages` declared in
 * Pi's settings files on disk plus the installed package's own `package.json`
 * name. Any throwing accessor counts as that signal being absent, never as a
 * crash.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

export const GENTLE_PI_INSTALL_COMMAND = "pi install npm:gentle-pi";
export const GENTLE_PI_MISSING_MESSAGE = `pi-workspaces: gentle-pi is not installed in this Pi, so the plugin is disabled. Install it with: ${GENTLE_PI_INSTALL_COMMAND} (then restart Pi).`;

export interface GentlePiProbeHost {
  getAllTools?: () => unknown;
  getCommands?: () => unknown;
  getSettings?: () => unknown;
}

export interface GentlePiProbeInput {
  host: GentlePiProbeHost | null | undefined;
  /** Process arguments (test seam); defaults to none so the caller passes `process.argv`. */
  argv?: readonly string[];
  /** Package-name reader for extension argument directories (test seam). */
  readPackageName?: (dir: string) => string | undefined;
  /** Packages read from Pi's settings files when the runtime actions are unbound (test seam). */
  settingsPackages?: readonly unknown[];
  /** Pi agent config directory; defaults to `PI_CODING_AGENT_DIR` or `~/.pi/agent`. */
  agentDir?: string;
  /** Project directory whose `.pi/settings.json` is read; defaults to `process.cwd()`. */
  cwd?: string;
  /** Text-file reader for the settings files (test seam). */
  readFileText?: (path: string) => string | undefined;
}

const GENTLE_PI_NAME = /gentle-(?:pi|shell)/i;
/** Tools only gentle-pi registers, so a tool-name match survives missing source metadata. */
const GENTLE_PI_TOOL_NAMES = new Set([
  "gentle_design",
  "gentle_design_comments",
  "gentle_guide",
  "gentle_todo",
]);
const EXTENSION_FLAGS = new Set(["-e", "--extension"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesGentlePi(value: unknown): boolean {
  return typeof value === "string" && GENTLE_PI_NAME.test(value);
}

function sourceMatchesGentlePi(item: unknown): boolean {
  if (!isRecord(item)) return false;
  const info = item.sourceInfo;
  if (!isRecord(info)) return false;
  return (
    matchesGentlePi(info.source) || matchesGentlePi(info.path) || matchesGentlePi(info.baseDir)
  );
}

function readPackageNameFromDir(dir: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name?: unknown;
    };
    return typeof parsed.name === "string" ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

function readFileTextOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function resolveAgentDir(input: GentlePiProbeInput): string {
  if (typeof input.agentDir === "string" && input.agentDir !== "") return input.agentDir;
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  return join(homedir(), ".pi", "agent");
}

/** Directories where a settings package entry is installed on disk. */
function installedPackageDirs(entry: unknown, agentDir: string): string[] {
  const specs: string[] = [];
  if (typeof entry === "string") specs.push(entry);
  else if (isRecord(entry)) {
    for (const value of [entry.source, entry.path, entry.dir]) {
      if (typeof value === "string" && value !== "") specs.push(value);
    }
  }
  const dirs: string[] = [];
  for (const raw of specs) {
    const spec = raw.split("#")[0] ?? raw;
    if (spec.startsWith("git:")) dirs.push(join(agentDir, "git", spec.slice(4)));
    else if (spec.startsWith("npm:"))
      dirs.push(join(agentDir, "npm", "node_modules", spec.slice(4)));
    else if (spec.startsWith("~/")) dirs.push(join(homedir(), spec.slice(2)));
    else if (isAbsolute(spec)) dirs.push(spec);
  }
  return dirs;
}

/** Whether one settings package entry is gentle-pi by name or by its installed package.json. */
function packageEntryMatches(
  entry: unknown,
  agentDir: string,
  readPackageName: (dir: string) => string | undefined,
): boolean {
  if (matchesGentlePi(entry)) return true;
  if (isRecord(entry)) {
    if (
      matchesGentlePi(entry.source) ||
      matchesGentlePi(entry.path) ||
      matchesGentlePi(entry.dir)
    ) {
      return true;
    }
  }
  for (const dir of installedPackageDirs(entry, agentDir)) {
    try {
      if (readPackageName(dir) === "gentle-pi") return true;
    } catch {
      // An unreadable package directory is not gentle-pi.
    }
  }
  return false;
}

/** `packages` arrays from Pi's global and project settings files; never throws. */
function readSettingsPackagesFromDisk(input: GentlePiProbeInput): unknown[] {
  const readFileText = input.readFileText ?? readFileTextOrUndefined;
  const agentDir = resolveAgentDir(input);
  const cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();
  const files = [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")];
  const packages: unknown[] = [];
  for (const file of files) {
    try {
      const text = readFileText(file);
      if (typeof text !== "string" || text.trim() === "") continue;
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && Array.isArray(parsed.packages)) packages.push(...parsed.packages);
    } catch {
      // One unreadable or malformed settings file leaves the other signal intact.
    }
  }
  return packages;
}

/** Whether a settings packages list names gentle-pi directly or through its installed package. */
function settingsPackagesMatchGentlePi(
  packages: readonly unknown[],
  input: GentlePiProbeInput,
): boolean {
  const readPackageName = input.readPackageName ?? readPackageNameFromDir;
  const agentDir = resolveAgentDir(input);
  for (const entry of packages) {
    if (packageEntryMatches(entry, agentDir, readPackageName)) return true;
  }
  return false;
}

/** Whether the host has gentle-pi loaded or installed. Never throws. */
export function gentlePiPresent(input: GentlePiProbeInput): boolean {
  const host = input?.host;
  if (host === null || host === undefined || typeof host !== "object") return false;

  try {
    if (typeof host.getAllTools === "function") {
      const tools = host.getAllTools();
      if (Array.isArray(tools)) {
        for (const tool of tools) {
          if (isRecord(tool) && typeof tool.name === "string") {
            if (GENTLE_PI_TOOL_NAMES.has(tool.name)) return true;
          }
          if (sourceMatchesGentlePi(tool)) return true;
        }
      }
    }
  } catch {
    // A throwing inventory counts as this signal being absent.
  }

  try {
    if (typeof host.getCommands === "function") {
      const commands = host.getCommands();
      if (Array.isArray(commands)) {
        for (const command of commands) {
          if (sourceMatchesGentlePi(command)) return true;
          if (
            isRecord(command) &&
            typeof command.name === "string" &&
            command.name.startsWith("gentle:")
          ) {
            return true;
          }
        }
      }
    }
  } catch {
    // Same fail-quiet contract as the tool inventory.
  }

  try {
    if (typeof host.getSettings === "function") {
      const settings = host.getSettings();
      const packages =
        isRecord(settings) && Array.isArray(settings.packages) ? settings.packages : [];
      if (settingsPackagesMatchGentlePi(packages, input)) return true;
    }
  } catch {
    // Settings are one signal among several.
  }

  if (Array.isArray(input.settingsPackages)) {
    if (settingsPackagesMatchGentlePi(input.settingsPackages, input)) return true;
  }

  const argv = Array.isArray(input.argv) ? input.argv : [];
  const readPackageName = input.readPackageName ?? readPackageNameFromDir;
  for (let at = 0; at < argv.length - 1; at += 1) {
    const arg = argv[at];
    if (typeof arg !== "string" || !EXTENSION_FLAGS.has(arg)) continue;
    const target = argv[at + 1];
    if (typeof target !== "string" || target.trim() === "") continue;
    if (matchesGentlePi(target) || matchesGentlePi(basename(target))) return true;
    try {
      const packageName = readPackageName(target);
      if (packageName === "gentle-pi") return true;
      if (packageName === undefined && readPackageName(dirname(target)) === "gentle-pi")
        return true;
    } catch {
      // A directory without a readable package.json is not gentle-pi.
    }
  }

  return false;
}

/**
 * The gate the extension entries call first. A host exposing none of Pi's
 * probe surfaces (`getAllTools`/`getCommands`/`getSettings`) is a minimal stub
 * that cannot load packages at all, so it passes through; a real Pi host is
 * probed and, when its runtime actions are still unbound (every `get*` call
 * throws while extensions load), the settings files on disk are the signal
 * that decides.
 */
export function requireGentlePi(input: GentlePiProbeInput): boolean {
  const host = input?.host;
  if (host === null || host === undefined || typeof host !== "object") return true;
  const probeable =
    typeof host.getAllTools === "function" ||
    typeof host.getCommands === "function" ||
    typeof host.getSettings === "function";
  if (!probeable) return true;
  if (gentlePiPresent(input)) return true;
  if (input.settingsPackages !== undefined) return false;
  return gentlePiPresent({
    ...input,
    settingsPackages: readSettingsPackagesFromDisk(input),
  });
}

const MISSING_WARNING_SLOT = Symbol.for("pi-workspaces.gentle-pi-missing-warning");

/**
 * Register the single session_start warning that gentle-pi is missing. The
 * four extension entries of this package call it, so the process-global slot
 * keeps the warning to one per run. Never throws.
 */
export function warnMissingGentlePi(pi: unknown): void {
  try {
    const slots = globalThis as unknown as Record<symbol, unknown>;
    if (slots[MISSING_WARNING_SLOT] === true) return;
    slots[MISSING_WARNING_SLOT] = true;
    const host = pi as {
      on?: (event: string, handler: (...args: unknown[]) => unknown) => unknown;
    } | null;
    if (typeof host?.on !== "function") return;
    host.on("session_start", (_event: unknown, ctx: unknown) => {
      try {
        const ui = (ctx as { ui?: { notify?: unknown } } | undefined)?.ui;
        const notify = ui?.notify;
        if (typeof notify === "function") {
          (notify as (message: string, kind?: string) => void).call(
            ui,
            GENTLE_PI_MISSING_MESSAGE,
            "warning",
          );
        }
      } catch {
        // A dead UI never breaks startup.
      }
    });
  } catch {
    // A host without session_start gets no warning; nothing is registered either way.
  }
}

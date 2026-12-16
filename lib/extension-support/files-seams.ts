// The two `/files` test seams, behind ONE process-wide slot, plus the stateless helpers the picker
// shares with the rest of the package.
//
// `setFilesTuiLoader` / `setFilesAgentLoader` replace the module the picker loads its TUI helpers
// and Pi's highlighter from; 15 test call sites set them, through the core's own exports. They are
// the one piece of `/files` two entries touch — the core exports the setters, the
// `extensions/files.ts` entry reads them — and Pi gives each entry its own module instances, so a
// module variable would be two variables. `processSlot` makes it one object on `globalThis`.
//
// Everything else here is stateless: the two overlay plumbing helpers, the session's registered
// worktree roots (the ODD rail and `/odd` read the same set), and Pi's highlighter seam.
//
// Nothing here reaches `lib/`: the test fixture loads this module OUTSIDE an entry's own import
// graph, so a `libRequire` in here would be a SECOND lib-seam instance — and its first read purges
// the require cache the entry already bound, handing one load two copies of every lib module. What
// the helpers need from `lib/` is handed in by the caller instead.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { processSlot } from "./process-slot.ts";

// Pi's OWN highlighter and language mapper, resolved LAZILY at open time and never imported at
// module load — this package ships no node_modules, so a static import would break every load. An
// absent package leaves the preview plain.
//
// The highlighter has a LIVE source ahead of that package: the class the running conversation
// instantiates (`UserMessageComponent` of the CLI's own bundle) carries
// `markdownTheme.highlightCode`, which is the bundle's own function and so the live theme's. The
// extension stores it here per process (`setFilesLiveHighlighter`) and the seam reads it on every
// call; the package reader below is the fallback for the frames before a prompt exists.
//
// The specifier is a constant rather than a literal for one reason only: this module is checked
// under the strict config, and a literal `import("@earendil-works/pi-tui")` of a package this
// repository does not install (a peer dependency, with no type declarations) is a compile error. The
// module resolved at runtime is the same one either way.
const TUI_PACKAGE = "@earendil-works/pi-tui";
const AGENT_PACKAGE = "@earendil-works/pi-coding-agent";

/** The two loaders one process shares: what the picker asks for, and what a test may replace. */
export interface FilesSeams {
  tui: () => Promise<any>;
  agent: () => Promise<any>;
  /**
   * The SYNTAX highlighter of the class the running conversation instantiates, once one exists
   * (`UserMessageComponent.markdownTheme.highlightCode`). Pi's package entry declares its own
   * module, but the CLI that runs is the bundle, whose copy of the theme is the live one: a
   * highlighter read off a live component is the bundle's own function, so it can never paint a
   * second copy's palette. Absent until the first prompt exists; the agent module's own
   * `highlightCode` is the fallback.
   */
  liveHighlight?: ((code: any, language: any) => any) | undefined;
}

/**
 * One file's `package.json`, parsed, or `undefined` when there is none to read there.
 */
function readPackageJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The entry one package declares for its own root — the `import` condition of its `exports` map
 * (Pi's own map carries no `require` condition), a bare `exports` string, or `main` — resolved
 * against the package's directory.
 */
function declaredEntry(pkg: any, specifier: string, dir: string): string | undefined {
  if (pkg === null || typeof pkg !== "object" || pkg.name !== specifier) return undefined;
  const exported = pkg.exports;
  const root =
    exported !== null && typeof exported === "object" && !Array.isArray(exported)
      ? exported["."]
      : exported;
  const named = root !== null && typeof root === "object" ? (root.import ?? root.default) : root;
  const relative =
    typeof named === "string" && named.length > 0
      ? named
      : typeof pkg.main === "string" && pkg.main.length > 0
        ? pkg.main
        : undefined;
  return relative === undefined ? undefined : path.resolve(dir, relative);
}

/** The file `process.argv[1]` names, and its real file: a bin symlink keeps its own name in argv. */
function launcherFiles(): string[] {
  const launcher = process.argv[1];
  if (typeof launcher !== "string" || launcher.length === 0) return [];
  const files = [launcher];
  try {
    const real = fs.realpathSync(launcher);
    if (real !== launcher) files.push(real);
  } catch {
    // A launcher that cannot be resolved simply has no second spelling.
  }
  return files;
}

/**
 * The entry of the package named `specifier` that THIS process's host is running from, or `undefined`.
 *
 * Pi launches from INSIDE its own package (`node <…>/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`,
 * or the real file a `.bin/pi` symlink points at), and a plugin's install carries no Pi packages for a bare
 * specifier to resolve against. So the package is found the way the host is running it: walk up from the
 * launcher to the directory whose `package.json` names the specifier, and read the entry that package
 * declares. Importing that file is the module instance the host itself runs — the theme the host has live is
 * the theme that paints, never a second copy's default. A bare node process, a test runner and a bundled
 * binary have no such launcher, and answer `undefined` so the caller keeps its own fallback.
 */
function hostPackageEntry(specifier: string): string | undefined {
  for (const launcher of launcherFiles()) {
    let dir = path.dirname(launcher);
    for (;;) {
      const entry = declaredEntry(readPackageJson(path.join(dir, "package.json")), specifier, dir);
      if (entry !== undefined) return entry;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

/**
 * Pi's highlighter module as this process's host has it: the host's own install first (one instance, its live
 * theme), then the bare specifier for a host that does install this package's peers next to it. Throws when
 * neither resolves, which the caller reports as its own failure.
 *
 * Only the AGENT package is routed this way. The TUI helpers beside it keep their bare specifier untouched.
 */
async function loadAgentPackage(): Promise<any> {
  const entry = hostPackageEntry(AGENT_PACKAGE);
  if (entry !== undefined) {
    try {
      return await import(pathToFileURL(entry).href);
    } catch {
      // A package it cannot import is no fallback given: the plain specifier below still gets its turn.
    }
  }
  return await import(AGENT_PACKAGE);
}

const filesSeams = (): FilesSeams =>
  processSlot<FilesSeams>("odd-worktree/files-seams/v1", () => ({
    tui: () => import(TUI_PACKAGE),
    agent: loadAgentPackage,
  }));

export function setFilesTuiLoader(loader: () => Promise<any>): void {
  filesSeams().tui = loader;
}

export function setFilesAgentLoader(loader: () => Promise<any>): void {
  filesSeams().agent = loader;
}

/**
 * Store the highlighter a LIVE conversation instance carries, or `undefined` to fall back to the
 * agent module's own. It is read on every call, so a highlighter that arrives after the seam was
 * warmed still paints the next frame — no re-warm is required for correctness.
 */
export function setFilesLiveHighlighter(
  highlight: ((code: any, language: any) => any) | undefined,
): void {
  filesSeams().liveHighlight = typeof highlight === "function" ? highlight : undefined;
}

/** The TUI helpers, or nothing when the host package is not there: the views paint less, never fail. */
export async function filesTuiHelpers(): Promise<any> {
  try {
    return (await filesSeams().tui()) || {};
  } catch {
    return {};
  }
}

/** Pi's package as it loads, throws included: the caller reports its own failure. */
export async function filesAgentModule(): Promise<any> {
  return await filesSeams().agent();
}

export function filesTerminalRows(hostTui: any): number {
  try {
    const rows = hostTui?.terminal ? hostTui.terminal.rows : undefined;
    if (Number.isFinite(rows) && rows > 0) return rows;
  } catch {
    // A hostile host object never breaks the panel.
  }
  return 24;
}

export function filesRepaint(hostTui: any): void {
  try {
    if (hostTui && typeof hostTui.requestRender === "function") hostTui.requestRender();
  } catch {
    // A repaint failure never breaks the panel.
  }
}

// The overlay settles ONCE, and a host that already closed it never turns that
// into a throw on the way out.
export function filesSettle(done: any, value: any): void {
  try {
    if (typeof done === "function") done(value);
  } catch {
    // A settled overlay is not a failed command.
  }
}

/**
 * Every close path of the picker overlay forces ONE full repaint after the
 * overlay settled.
 *
 * The order matters: the overlay settles and this repaint lands while the
 * terminal is STILL the session's, and only afterwards does `mountFilesPicker`
 * start the editor (which stops the terminal for the duration). Pi restores the
 * editor behind a closed overlay with an incremental diff render, and a
 * fullscreen overlay's stale cell state survives that pass: the prompt keeps
 * working while the screen stops updating. `requestRender(true)` resets the
 * written-frame state so the next paint rewrites EVERY cell. `done` runs first,
 * so the overlay is torn down before the forced paint is scheduled, and a dead
 * terminal never breaks the close path.
 */
export function filesCloseOverlay(hostTui: any, done: any) {
  return (value: any) => {
    filesSettle(done, value);
    try {
      if (hostTui && typeof hostTui.requestRender === "function") hostTui.requestRender(true);
    } catch {
      // Best-effort repaint: never break the overlay's close path.
    }
  };
}

/**
 * The worktrees THIS SESSION registered through the host's
 * `worktree_register` tool. The tool's durable store is the session
 * itself: one `custom` entry per registration under the shared
 * `gentle-pi.session-worktree/v1` type, carrying `{ sessionId, root, evidence }`.
 * Only the current session's records count — the same current-session check the
 * registry on the host side makes — so a forked or resumed session reads its own
 * rows. An unreadable session manager, a missing session id and a malformed entry
 * all read as "nothing registered", never as a throw.
 *
 * `customType` is the shared entry type `worktree_register` writes, read by the CALLER through its
 * own lib seam: see the header for why this module cannot require it itself.
 */
export function filesSessionWorktreeRoots(ctx: any, customType: string): string[] {
  const sm = ctx?.sessionManager ? ctx.sessionManager : null;
  if (!sm) return [];
  const safe = (fn: () => any) => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const sessionId =
    typeof sm.getSessionId === "function" ? safe(() => sm.getSessionId()) : undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return [];
  // The ACTIVE branch, not the append-only list: a registration that lives only
  // on an abandoned branch is alternative history, and a worktree nobody
  // registered on this path must not keep its documents in scope. A manager
  // without the branch accessor keeps the append-only answer.
  const entries =
    typeof sm.getBranch === "function"
      ? (safe(() => sm.getBranch()) ??
        (typeof sm.getEntries === "function" ? safe(() => sm.getEntries()) : undefined))
      : typeof sm.getEntries === "function"
        ? safe(() => sm.getEntries())
        : undefined;
  if (!Array.isArray(entries)) return [];
  const roots: string[] = [];
  for (const entry of entries) {
    if (entry?.type !== "custom" || entry.customType !== customType) continue;
    const data = entry.data;
    if (!data || typeof data !== "object") continue;
    if (data.sessionId !== sessionId) continue;
    if (typeof data.root !== "string" || data.root.length === 0) continue;
    roots.push(data.root);
  }
  return roots;
}

/**
 * Pi's highlighter and language mapper, resolved once per open. The
 * `highlight` seam hands back `undefined` for anything that is not real syntax
 * colour: Pi paints a language whose grammar it has not loaded with the same
 * uniform code tone it uses for no language at all, and the two passes are how
 * that is told apart. Every throw degrades to plain text, never to a partial
 * paint.
 */
export async function filesAgentSeam(): Promise<any> {
  let agent: any;
  try {
    agent = await filesAgentModule();
  } catch {
    agent = undefined;
  }
  if (agent === null || typeof agent !== "object") agent = undefined;
  const seams = filesSeams();
  // The LIVE highlighter wins over the agent module's own: a highlighter read off the class the
  // running conversation instantiates is the running bundle's function and its own theme. It is
  // asked per call (never captured) so one that arrives after this seam was warmed still paints.
  const highlight = (code: any, language: any) => {
    const live = seams.liveHighlight;
    const paint =
      typeof live === "function"
        ? live
        : agent !== undefined && typeof agent.highlightCode === "function"
          ? agent.highlightCode
          : undefined;
    if (paint === undefined) return undefined;
    try {
      const painted = paint(code, language);
      if (!Array.isArray(painted)) return undefined;
      const plain = paint(code);
      if (
        Array.isArray(plain) &&
        plain.length === painted.length &&
        plain.every((line: any, index: number) => line === painted[index])
      ) {
        return undefined;
      }
      return painted;
    } catch {
      return undefined;
    }
  };
  const languageForPath =
    agent !== undefined && typeof agent.getLanguageFromPath === "function"
      ? (filePath: any) => {
          try {
            const language = agent.getLanguageFromPath(filePath);
            return typeof language === "string" && language.length > 0 ? language : undefined;
          } catch {
            return undefined;
          }
        }
      : undefined;
  return { highlight, languageForPath };
}

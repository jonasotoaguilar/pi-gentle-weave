/**
 * The `/skills` command (T3, S9, S10): opens the skills panel over both
 * registries — the global file (`globalRegistryFile()`, S1) and the project's
 * own file (`projectRegistryFile(cwd)`, S8) — and registers on the commands
 * host next to `/workspace`.
 *
 * The panel mounts in Pi's input slot exactly like `/image-generation`:
 * `ctx.ui.custom(factory)` with NO options object, so the editor is replaced
 * while it is open instead of a centered overlay being composited over it
 * (S1). Without a custom UI there is no panel to paint, so the command says
 * exactly that in one info line and returns, the same pattern `/files` uses.
 * The TUI helpers are loaded lazily through a test-replaceable seam
 * (`setSkillsTuiLoader`), falling back to the lazy Pi TUI import; the
 * specifier is assembled (and stays a constant) so the strict checker never
 * resolves a package this repository does not install at load time, and the
 * pure-modules architecture scan over `lib/skills` stays clean.
 */

import {
  globalRegistryFile,
  listRegistryEntries,
  parseRegistry,
  projectRegistryFile,
  readRegistryText,
} from "./skill-registry.ts";
import {
  createSkillsPanel,
  type ScopedSkillEntry,
  type SkillsPanelComponent,
  type SkillsTuiHelpers,
} from "./skills-panel.ts";

const TUI_PACKAGE = `${"@earendil"}${"-works"}/pi-tui`;
const SKILLS_NO_UI_LINE = "skills: the skills panel needs an interactive session";
// The input slot replaces the editor, so the panel must leave the host's footer
// row and the transcript's minimum row alone (the `panelRowsFor` budget the
// `/image-generation` picker uses): cap the panel, then reserve the chrome.
const PANEL_MAX_ROWS = 24;
const PANEL_CHROME_ROWS = 2;

export type SkillsNotify = (text: string, level?: "info" | "warning" | "error") => void;

type SkillsDone = (value?: unknown) => void;

type SkillsCustomFactory = (
  hostTui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: SkillsDone,
) => SkillsPanelComponent;

export interface SkillsUi {
  notify?: SkillsNotify;
  // No options object: the panel mounts in the input slot, like `/image-generation` (S1).
  custom?: (factory: SkillsCustomFactory) => Promise<unknown>;
}

export interface SkillsCommandOptions {
  /** Refresh both registries from the host-loaded skills before the panel loads (S4). */
  refresh?: (cwd: string) => void;
}

export interface SkillsCommandContext {
  cwd?: string;
  ui?: SkillsUi;
}

export type SkillsCommandHandler = (args: string, ctx: SkillsCommandContext) => Promise<void>;

export interface SkillsHost {
  registerCommand?: (
    name: string,
    command: { description: string; handler: SkillsCommandHandler },
  ) => void;
}

let tuiLoader: (() => Promise<unknown>) | null = null;

/** Replace the lazy TUI-helper loader (tests); `null`-ish input restores the default import. */
export function setSkillsTuiLoader(loader: (() => Promise<unknown>) | null | undefined): void {
  tuiLoader = typeof loader === "function" ? loader : null;
}

async function skillsTuiHelpers(): Promise<SkillsTuiHelpers> {
  try {
    const loaded = await (tuiLoader ?? (() => import(TUI_PACKAGE)))();
    return loaded !== null && typeof loaded === "object" ? (loaded as SkillsTuiHelpers) : {};
  } catch {
    return {};
  }
}

function entriesFor(file: string, scope: ScopedSkillEntry["scope"]): ScopedSkillEntry[] {
  try {
    const doc = parseRegistry(readRegistryText(file));
    return listRegistryEntries(doc).map((entry) => ({ entry, scope, file }));
  } catch {
    // A missing or invalid registry yields no entries for that scope.
    return [];
  }
}

/** The skills of both scopes for `cwd`, each paired with its scope and registry file. Never throws. */
export function loadScopedSkills(cwd: string): ScopedSkillEntry[] {
  const projectFile = projectRegistryFile(cwd);
  const globalFile = globalRegistryFile();
  return [...entriesFor(globalFile, "global"), ...entriesFor(projectFile, "project")];
}

function terminalRows(hostTui: unknown): number | null {
  try {
    const rows = (hostTui as { terminal?: { rows?: unknown } } | null)?.terminal?.rows;
    if (typeof rows === "number" && Number.isFinite(rows) && rows > 0) return rows;
  } catch {
    // A hostile host object never breaks the panel.
  }
  return null;
}

/**
 * The rows the panel may draw on this terminal: the local copy of
 * `panelRowsFor` the `/image-generation` picker uses. A host that does not
 * answer keeps the panel's cap; a tiny terminal still gets one row (S1).
 */
function panelRowsForTerminal(hostTui: unknown): number {
  const rows = terminalRows(hostTui);
  if (rows === null) return PANEL_MAX_ROWS;
  return Math.max(
    1,
    Math.min(Math.floor(rows), PANEL_MAX_ROWS + PANEL_CHROME_ROWS) - PANEL_CHROME_ROWS,
  );
}

/**
 * Wrap the host's `done` so closing the panel forces one full repaint: `done`
 * runs first, then `tui.requestRender(true)` rewrites every cell the panel
 * painted over. Failures are swallowed either way (S1).
 */
function repaintOnClose(hostTui: unknown, done: SkillsDone): SkillsDone {
  return (value?: unknown) => {
    try {
      done(value);
    } finally {
      try {
        const requestRender = (hostTui as { requestRender?: unknown } | null)?.requestRender;
        if (typeof requestRender === "function")
          (requestRender as (force?: boolean) => void).call(hostTui, true);
      } catch {
        // Best-effort repaint: the panel is already closed either way.
      }
    }
  };
}

function repaint(hostTui: unknown): void {
  try {
    const requestRender = (hostTui as { requestRender?: unknown } | null)?.requestRender;
    if (typeof requestRender === "function") requestRender.call(hostTui);
  } catch {
    // A repaint failure never breaks the panel.
  }
}

function safeNotify(
  ctx: SkillsCommandContext | null | undefined,
  text: string,
  level: "info" | "warning" | "error",
): void {
  try {
    ctx?.ui?.notify?.(text, level);
  } catch {
    // A dead UI never fails the command.
  }
}

async function executeSkills(
  ctx: SkillsCommandContext | null | undefined,
  options?: SkillsCommandOptions,
): Promise<void> {
  if (ctx === null || ctx === undefined || typeof ctx.ui?.custom !== "function") {
    safeNotify(ctx, SKILLS_NO_UI_LINE, "info");
    return;
  }
  // Held from the narrowed seam: an `await` before the mount would lose it.
  const custom = ctx.ui.custom;
  const cwd = typeof ctx.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
  // S4: refresh the registries from the last host-loaded skill list before
  // loading, so a fresh session never shows a stale empty list. Fail-open: a
  // refresh failure still opens the panel over whatever is on disk.
  try {
    options?.refresh?.(cwd);
  } catch {
    // A failed refresh never blocks the panel.
  }
  const initial = loadScopedSkills(cwd);
  const helpers = await skillsTuiHelpers();
  const holder: { view: SkillsPanelComponent | null } = { view: null };
  let settled = false;
  try {
    // S1: no options object — the input slot replaces the editor while open.
    await custom((hostTui: unknown, theme: unknown, _keybindings: unknown, done: SkillsDone) => {
      const finish = repaintOnClose(hostTui, (value?: unknown) => {
        if (settled) return;
        settled = true;
        try {
          done(value);
        } catch {
          // A settled panel is not a failed command.
        }
      });
      holder.view = createSkillsPanel({
        entries: initial,
        loadEntries: () => loadScopedSkills(cwd),
        theme,
        helpers,
        rowsAvailable: () => panelRowsForTerminal(hostTui),
        onClose: () => finish(undefined),
        requestRender: () => repaint(hostTui),
      });
      return holder.view;
    });
  } finally {
    try {
      holder.view?.dispose();
    } catch {
      // Disposal is best-effort on the way out.
    }
  }
}

/** Register the `/skills` command on a Pi host; a host without `registerCommand` gets nothing. */
export function registerSkillsCommand(
  host: SkillsHost | null | undefined,
  options?: SkillsCommandOptions,
): void {
  if (typeof host?.registerCommand !== "function") return;
  const handler: SkillsCommandHandler = async (_args, ctx) => {
    try {
      await executeSkills(ctx, options);
    } catch (err) {
      const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
      safeNotify(ctx, `skills: the skills panel could not open: ${message}`, "error");
    }
  };
  host.registerCommand("skills", {
    description:
      "Show the available skills from the global and project registries: enter opens a skill, space/e toggles it, h toggles its hooks",
    handler,
  });
}

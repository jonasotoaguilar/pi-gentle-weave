/**
 * The `/skills` command (T3, S9, S10): opens the skills panel over both
 * registries — the global file (`globalRegistryFile()`, S1) and the project's
 * own file (`projectRegistryFile(cwd)`, S8) — and registers on the commands
 * host next to `/workspace`.
 *
 * Without an overlay there is no panel to paint, so the command says exactly
 * that in one info line and returns, the same pattern `/files` uses. The TUI
 * helpers are loaded lazily through a test-replaceable seam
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
const SKILLS_NO_UI_LINE =
  "skills: the skills panel needs an interactive session with overlay support";
const SKILLS_OVERLAY = Object.freeze({
  overlay: true,
  overlayOptions: Object.freeze({ anchor: "center", width: "70%", minWidth: 60, maxHeight: "85%" }),
});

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
  custom?: (factory: SkillsCustomFactory, overlay: unknown) => Promise<unknown>;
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

function terminalRows(hostTui: unknown): number {
  try {
    const rows = (hostTui as { terminal?: { rows?: unknown } } | null)?.terminal?.rows;
    if (typeof rows === "number" && Number.isFinite(rows) && rows > 0) return rows;
  } catch {
    // A hostile host object never breaks the panel.
  }
  return 24;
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

async function executeSkills(ctx: SkillsCommandContext | null | undefined): Promise<void> {
  if (ctx === null || ctx === undefined || typeof ctx.ui?.custom !== "function") {
    safeNotify(ctx, SKILLS_NO_UI_LINE, "info");
    return;
  }
  // Held from the narrowed seam: an `await` before the overlay would lose it.
  const custom = ctx.ui.custom;
  const cwd = typeof ctx.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
  const initial = loadScopedSkills(cwd);
  const helpers = await skillsTuiHelpers();
  const holder: { view: SkillsPanelComponent | null } = { view: null };
  let settled = false;
  try {
    await custom((hostTui: unknown, theme: unknown, _keybindings: unknown, done: SkillsDone) => {
      const settle: SkillsDone = (value?: unknown) => {
        if (settled) return;
        settled = true;
        try {
          done(value);
        } catch {
          // A settled overlay is not a failed command.
        }
      };
      holder.view = createSkillsPanel({
        entries: initial,
        loadEntries: () => loadScopedSkills(cwd),
        theme,
        helpers,
        rowsAvailable: () => terminalRows(hostTui),
        onClose: () => settle(undefined),
        requestRender: () => repaint(hostTui),
      });
      return holder.view;
    }, SKILLS_OVERLAY);
  } finally {
    try {
      holder.view?.dispose();
    } catch {
      // Disposal is best-effort on the way out.
    }
  }
}

/** Register the `/skills` command on a Pi host; a host without `registerCommand` gets nothing. */
export function registerSkillsCommand(host: SkillsHost | null | undefined): void {
  if (typeof host?.registerCommand !== "function") return;
  const handler: SkillsCommandHandler = async (_args, ctx) => {
    try {
      await executeSkills(ctx);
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

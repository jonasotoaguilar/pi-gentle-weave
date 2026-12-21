/**
 * The user-facing commands wired into Pi.
 *
 * `/workspace` (also `alt+e`) opens the manager seam: every workspace and conversation action is a
 * key in that panel. `/workspace-status` prints the read-only diagnostics report; it is the
 * only sibling command and never changes state.
 */

import type { FilesCommandContext } from "../extensions/files.ts";
import { openFilesAt } from "../extensions/files.ts";
import { openOddPanel } from "../extensions/odd.ts";
import type { PiCommandContext, PiCommandDefinition, PiHost } from "./api.ts";
import {
  clearPrStrategyMode,
  isPrStrategyMode,
  PR_STRATEGY_MODES,
  type PrStrategyMode,
  prStrategyModeLine,
  prStrategyState,
  setGlobalPrStrategyMode,
  setPrStrategyMode,
} from "./chained-pr/pr-strategy-mode.ts";
import {
  createPrStrategyPanel,
  type PrStrategyPanelComponent,
} from "./chained-pr/pr-strategy-panel.ts";
import {
  type ContentQualityToggleState,
  clearContentQualityToggle,
  effectiveHooksEnabled,
  readContentQualityToggle,
  readGlobalContentQualityDefault,
  setContentQualityToggle,
  setGlobalContentQualityDefault,
} from "./content-quality/toggle.ts";
import {
  type ContentQualityPanelComponent,
  createContentQualityPanel,
} from "./content-quality-panel.ts";
import { createWorkspaceManager, diagnosticsLines, workspaceListLines } from "./manager.ts";
import {
  disableOddVersioning,
  enableOddVersioning,
  getOddTrackedStatus,
  type OddTrackedResult,
} from "./odd-tracked.ts";
import { createOddTrackedPanel, type OddTrackedPanelComponent } from "./odd-tracked-panel.ts";
import { resumeConversation, startConversationInWorkspace } from "./routing.ts";
import type { RuntimeState } from "./runtime.ts";

export interface ContentQualityCommandInfo {
  /** Resolved `contentQuality.enabled` (config layers only, before any per-repo marker). */
  configEnabled: boolean;
  /** Human-readable config source: `project config`, `global config`, `default off` or `config`. */
  configSource: string;
}

export interface CommandDeps {
  state(): RuntimeState | null;
  /**
   * Resolved content-quality config for the `/content-quality` status source;
   * defaults to off. `projectTrusted` is the host's project-trust verdict
   * when the context exposes one (undefined otherwise), so an ignored
   * project setting is never attributed to the project layer.
   */
  contentQualityInfo?(cwd: string, projectTrusted?: boolean): ContentQualityCommandInfo;
  /** Notified after a successful `/content-quality` toggle so the running session applies it at once. */
  onContentQualityToggle?(cwd: string, marker: ContentQualityToggleState): void | Promise<void>;
}

const DISABLED_MESSAGE =
  "pi-workspaces: workspace isolation is disabled by configuration (piWorkspaces.enabled=false); nothing was created or changed.";

/**
 * Show a notice, discarding the failure of a stale context: Pi invalidates the last error after a
 * replacement, so the failure of a switch that already tore the session down has no UI to reach.
 */
function notifySafely(ctx: PiCommandContext, message: string, kind: "info" | "error"): void {
  try {
    ctx.ui.notify(message, kind);
  } catch {
    // A stale context cannot show UI; the outcome is already recorded in the registry.
  }
}

async function runWorkspace(
  _args: string,
  ctx: PiCommandContext,
  deps: CommandDeps,
): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  const outcome = await createWorkspaceManager({ state, ctx }).open();
  if (outcome.kind === "odd") {
    await openOddPanel(outcome.oddPath, ctx);
    return;
  }
  if (outcome.kind === "files") {
    await openFilesAt(outcome.path, ctx as unknown as FilesCommandContext);
    return;
  }
  if (outcome.kind === "switch") {
    const request = outcome.request;
    const result =
      request.kind === "resume"
        ? await resumeConversation({
            ctx,
            sessionFile: request.sessionFile,
            label: request.label,
          })
        : await startConversationInWorkspace({
            state,
            ctx,
            workspaceId: request.workspaceId,
          });
    // After a successful switch this ctx is stale and must not be used again; the replacement
    // session is its own feedback, and the switch reports those outcomes as `stale` so this path
    // never touches a context Pi has already replaced.
    if (!result.ok && result.stale !== true) notifySafely(ctx, result.message, "error");
    return;
  }
  if (outcome.kind !== "unavailable") return;
  for (const line of workspaceListLines(state)) ctx.ui.notify(line, "info");
  ctx.ui.notify(`pi-workspaces: ${outcome.reason}`, "info");
}

// ---------------------------------------------------------------------------
// `/odd-tracked` (odd-tracked-command T1, S1/S4): the selector panel in Pi's
// input slot (`ctx.ui.custom(factory)` with NO options, like `/skills`),
// toggling the marked local `info/exclude` rule via `lib/odd-tracked.ts`.
// Without a custom UI the command falls back to a status notice (or applies
// an explicit `on`/`off` argument), so it never writes silently.
// ---------------------------------------------------------------------------

const ODD_TRACKED_TUI_PACKAGE = `${"@earendil"}${"-works"}/pi-tui`;
const ODD_TRACKED_PANEL_MAX_ROWS = 24;
const ODD_TRACKED_PANEL_CHROME_ROWS = 2;

type OddTrackedDone = (value?: unknown) => void;
type OddTrackedCustomFactory = (
  hostTui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: OddTrackedDone,
) => OddTrackedPanelComponent;

interface OddTrackedUiShape {
  notify?: (message: string, kind?: "info" | "warning" | "error") => void;
  custom?: (factory: OddTrackedCustomFactory) => Promise<unknown>;
}

let oddTrackedTuiLoader: (() => Promise<unknown>) | null = null;

/** Replace the lazy TUI-helper loader (tests); `null`-ish input restores the default import. */
export function setOddTrackedTuiLoader(loader: (() => Promise<unknown>) | null | undefined): void {
  oddTrackedTuiLoader = typeof loader === "function" ? loader : null;
}

async function oddTrackedTuiHelpers(): Promise<Record<string, unknown>> {
  try {
    const loaded = await (oddTrackedTuiLoader ?? (() => import(ODD_TRACKED_TUI_PACKAGE)))();
    return loaded !== null && typeof loaded === "object" ? (loaded as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function oddTrackedNotify(
  ctx: PiCommandContext,
  message: string,
  kind: "info" | "warning" | "error",
): void {
  try {
    ctx.ui.notify(message, kind);
  } catch {
    // A stale context cannot show UI.
  }
}

function oddTrackedResultKind(result: OddTrackedResult): "info" | "warning" | "error" {
  if (!result.ok) return "error";
  return result.state === "never" ? "warning" : "info";
}

function panelRowsForTerminal(hostTui: unknown): number {
  try {
    const rows = (hostTui as { terminal?: { rows?: unknown } } | null)?.terminal?.rows;
    if (typeof rows === "number" && Number.isFinite(rows) && rows > 0) {
      return Math.max(
        1,
        Math.min(Math.floor(rows), ODD_TRACKED_PANEL_MAX_ROWS + ODD_TRACKED_PANEL_CHROME_ROWS) -
          ODD_TRACKED_PANEL_CHROME_ROWS,
      );
    }
  } catch {
    // A hostile host object never breaks the panel.
  }
  return ODD_TRACKED_PANEL_MAX_ROWS;
}

function oddTrackedRepaint(hostTui: unknown, force = false): void {
  try {
    const requestRender = (hostTui as { requestRender?: unknown } | null)?.requestRender;
    if (typeof requestRender === "function")
      (requestRender as (f?: boolean) => void).call(hostTui, force ? true : undefined);
  } catch {
    // Best-effort repaint.
  }
}

async function applyOddTracked(cwd: string, action: "on" | "off"): Promise<OddTrackedResult> {
  return action === "on" ? enableOddVersioning(cwd) : disableOddVersioning(cwd);
}

async function runOddTracked(args: string, ctx: PiCommandContext): Promise<void> {
  const cwd = typeof ctx.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
  const raw = args.trim().toLowerCase();
  if (raw === "on" || raw === "off" || raw === "enable" || raw === "disable") {
    const action = raw === "on" || raw === "enable" ? "on" : "off";
    try {
      const result = await applyOddTracked(cwd, action);
      oddTrackedNotify(ctx, result.message, oddTrackedResultKind(result));
    } catch (err) {
      const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
      oddTrackedNotify(ctx, `odd versioning could not be changed: ${message}`, "error");
    }
    return;
  }
  if (raw !== "") {
    oddTrackedNotify(
      ctx,
      `odd-tracked: unknown option "${args.trim()}". Use /odd-tracked, /odd-tracked on or /odd-tracked off.`,
      "error",
    );
    return;
  }
  let status: Awaited<ReturnType<typeof getOddTrackedStatus>>;
  try {
    status = await getOddTrackedStatus(cwd);
  } catch (err) {
    const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
    oddTrackedNotify(ctx, `odd versioning status could not be read: ${message}`, "error");
    return;
  }
  if (status.state === "not-git") {
    oddTrackedNotify(ctx, "odd-tracked: not a git repository; nothing was changed", "error");
    return;
  }
  const ui = ctx.ui as unknown as OddTrackedUiShape;
  if (typeof ui?.custom !== "function") {
    oddTrackedNotify(
      ctx,
      `${status.message} — open /odd-tracked in an interactive session to change it`,
      "info",
    );
    return;
  }
  const custom = ui.custom;
  const helpers = await oddTrackedTuiHelpers();
  const holder: { view: OddTrackedPanelComponent | null } = { view: null };
  let settled = false;
  try {
    // No options object: the panel mounts in the input slot, like `/skills`.
    await custom(
      (hostTui: unknown, theme: unknown, _keybindings: unknown, done: OddTrackedDone) => {
        const finish = (value?: unknown) => {
          if (settled) return;
          settled = true;
          try {
            done(value);
          } catch {
            // A settled panel is not a failed command.
          } finally {
            oddTrackedRepaint(hostTui, true);
          }
        };
        holder.view = createOddTrackedPanel({
          status: { state: status.state, detail: status.detail },
          theme,
          helpers: helpers as never,
          rowsAvailable: () => panelRowsForTerminal(hostTui),
          requestRender: () => oddTrackedRepaint(hostTui),
          onClose: () => finish(undefined),
          applyAction: async (action) => {
            const result = await applyOddTracked(cwd, action);
            return { ok: result.ok, message: result.message, kind: oddTrackedResultKind(result) };
          },
          notify: (message, kind) => oddTrackedNotify(ctx, message, kind ?? "info"),
        });
        return holder.view;
      },
    );
  } catch (err) {
    const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
    oddTrackedNotify(ctx, `odd-tracked: the panel could not open: ${message}`, "error");
  } finally {
    try {
      holder.view?.dispose();
    } catch {
      // Disposal is best-effort on the way out.
    }
  }
}

// ---------------------------------------------------------------------------
// `/pr-strategy`: select the strategy mode `pr_publish` honours. With
// a `ask|single-pr|stacked-main|feature-main` argument the mode applies
// directly and persists as this repository's override; `global <mode>` sets
// the user-wide default new repositories inherit, and `reset` drops the
// repository override so it inherits that default again. With no argument the
// selector panel opens in the input slot like `/odd-tracked`; without a custom
// UI the active mode is reported in a notice. Works with or without `gh stack`.
// ---------------------------------------------------------------------------

type PrStrategyDone = (value?: unknown) => void;
type PrStrategyCustomFactory = (
  hostTui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: PrStrategyDone,
) => PrStrategyPanelComponent;

interface PrStrategyUiShape {
  notify?: (message: string, kind?: "info" | "warning" | "error") => void;
  custom?: (factory: PrStrategyCustomFactory) => Promise<unknown>;
}

function prStrategyNotify(
  ctx: PiCommandContext,
  message: string,
  kind: "info" | "warning" | "error",
): boolean {
  try {
    const notify = (ctx.ui as PrStrategyUiShape | undefined)?.notify;
    if (typeof notify !== "function") return false;
    notify.call(ctx.ui, message, kind);
    return true;
  } catch {
    // A stale context cannot show UI; the caller returns the message instead.
    return false;
  }
}

function applyPrStrategyMode(cwd: string, mode: PrStrategyMode): { ok: boolean; message: string } {
  try {
    setPrStrategyMode(cwd, mode);
    return { ok: true, message: `pr-strategy: ${prStrategyModeLine(mode)}` };
  } catch (error) {
    const message = String((error && (error as { message?: unknown }).message) || error).split(
      "\n",
    )[0];
    return { ok: false, message: `pr-strategy mode could not be changed: ${message}` };
  }
}

function applyGlobalPrStrategyMode(mode: PrStrategyMode): { ok: boolean; message: string } {
  try {
    setGlobalPrStrategyMode(mode);
    return { ok: true, message: `pr-strategy: global default: ${mode}` };
  } catch (error) {
    const message = String((error && (error as { message?: unknown }).message) || error).split(
      "\n",
    )[0];
    return { ok: false, message: `pr-strategy global default could not be changed: ${message}` };
  }
}

function clearPrStrategyOverride(cwd: string): { ok: boolean; message: string } {
  try {
    const cleared = clearPrStrategyMode(cwd);
    const active = prStrategyModeLine(prStrategyState(cwd).mode);
    return {
      ok: true,
      message: cleared
        ? `pr-strategy: project override cleared · ${active}`
        : `pr-strategy: no project override · ${active}`,
    };
  } catch (error) {
    const message = String((error && (error as { message?: unknown }).message) || error).split(
      "\n",
    )[0];
    return { ok: false, message: `pr-strategy project override could not be cleared: ${message}` };
  }
}

const PR_STRATEGY_USAGE = `Valid modes: ${PR_STRATEGY_MODES.join(", ")}.`;

async function runPrStrategy(args: string, ctx: PiCommandContext): Promise<string | undefined> {
  const cwd = typeof ctx.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
  const raw = args.trim().toLowerCase();
  const tokens = raw.split(/\s+/).filter((token) => token.length > 0);
  if (raw !== "") {
    let result: { ok: boolean; message: string };
    if (tokens[0] === "global") {
      const mode = tokens[1];
      result =
        tokens.length === 2 && mode !== undefined && isPrStrategyMode(mode)
          ? applyGlobalPrStrategyMode(mode)
          : {
              ok: false,
              message: `pr-strategy: usage: /pr-strategy global <mode>. ${PR_STRATEGY_USAGE}`,
            };
    } else if (raw === "reset") {
      result = clearPrStrategyOverride(cwd);
    } else if (isPrStrategyMode(raw)) {
      result = applyPrStrategyMode(cwd, raw);
    } else {
      result = {
        ok: false,
        message: `pr-strategy: unknown mode "${args.trim()}". ${PR_STRATEGY_USAGE} Or use /pr-strategy global <mode> or /pr-strategy reset.`,
      };
    }
    const notified = prStrategyNotify(ctx, result.message, result.ok ? "info" : "error");
    return notified ? undefined : result.message;
  }
  const state = prStrategyState(cwd);
  const current = state.mode;
  const ui = ctx.ui as unknown as PrStrategyUiShape | undefined;
  // S10 headless host: a no-op `ui.custom` with `hasUI === false` (or no UI
  // at all) must never be called — report the active mode in a notice instead.
  const noUiSurface =
    (ctx as { hasUI?: unknown }).hasUI === false || ctx.ui === null || ctx.ui === undefined;
  if (noUiSurface || typeof ui?.custom !== "function") {
    const message = `pr-strategy: ${prStrategyModeLine(current)} — open /pr-strategy in an interactive session to change it`;
    const notified = prStrategyNotify(ctx, message, "info");
    // With ui.notify the notice is the report; with no ui channel at all,
    // return the status text so the result is never silently swallowed.
    return notified ? undefined : message;
  }
  const custom = ui.custom;
  const helpers = await oddTrackedTuiHelpers();
  const holder: { view: PrStrategyPanelComponent | null } = { view: null };
  let settled = false;
  try {
    await custom(
      (hostTui: unknown, theme: unknown, _keybindings: unknown, done: PrStrategyDone) => {
        const finish = (value?: unknown) => {
          if (settled) return;
          settled = true;
          try {
            done(value);
          } catch {
            // A settled panel is not a failed command.
          } finally {
            oddTrackedRepaint(hostTui, true);
          }
        };
        holder.view = createPrStrategyPanel({
          mode: current,
          modeSource: state.source,
          globalMode: state.globalMode,
          theme,
          helpers: helpers as never,
          rowsAvailable: () => panelRowsForTerminal(hostTui),
          requestRender: () => oddTrackedRepaint(hostTui),
          onClose: () => finish(undefined),
          applyMode: async (mode) => {
            const result = applyPrStrategyMode(cwd, mode);
            return {
              ok: result.ok,
              message: result.message,
              kind: result.ok ? ("info" as const) : ("error" as const),
            };
          },
          applyGlobalMode: async (mode) => {
            const result = applyGlobalPrStrategyMode(mode);
            return {
              ok: result.ok,
              message: result.message,
              kind: result.ok ? ("info" as const) : ("error" as const),
            };
          },
          clearProjectMode: async () => {
            const result = clearPrStrategyOverride(cwd);
            return {
              ok: result.ok,
              message: result.message,
              kind: result.ok ? ("info" as const) : ("error" as const),
            };
          },
          notify: (message, kind) => prStrategyNotify(ctx, message, kind ?? "info"),
        });
        return holder.view;
      },
    );
  } catch (err) {
    const detail = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
    const message = `pr-strategy: the panel could not open: ${detail}`;
    const notified = prStrategyNotify(ctx, message, "error");
    return notified ? undefined : message;
  } finally {
    try {
      holder.view?.dispose();
    } catch {
      // Disposal is best-effort on the way out.
    }
  }
}

// `/content-quality`: toggles the automatic comment-feedback hooks for
// this repository via the per-repo marker in the common git `info/exclude`
// (`lib/content-quality/toggle.ts`), mirroring `/odd-tracked` conventions —
// result-object messages, never a throw for expected failures, and the running
// session is told at once through `deps.onContentQualityToggle`. With no
// argument (and an interactive UI) it opens the `Content quality` selector
// panel in the input slot, mirroring `/odd-tracked`; `status` and hosts
// without `ui.custom` keep the text notice.
// ---------------------------------------------------------------------------

const CONTENT_QUALITY_USAGE =
  "Use /content-quality, /content-quality on, /content-quality off, /content-quality reset, /content-quality global on|off or /content-quality status.";

function contentQualityInfoFor(
  deps: CommandDeps,
  cwd: string,
  ctx?: PiCommandContext,
): ContentQualityCommandInfo {
  try {
    const info = deps.contentQualityInfo?.(cwd, projectTrustedOf(ctx));
    if (info !== undefined) return info;
  } catch {
    // A failing info provider falls back to the built-in default (off).
  }
  return { configEnabled: false, configSource: "default off" };
}

/**
 * The host's project-trust verdict for this context, when it exposes one
 * (`ctx.isProjectTrusted()` in real Pi); `undefined` for hosts without it.
 */
function projectTrustedOf(ctx: PiCommandContext | undefined): boolean | undefined {
  try {
    const probe = (ctx as unknown as { isProjectTrusted?: unknown } | undefined)?.isProjectTrusted;
    if (typeof probe !== "function") return undefined;
    const verdict = (probe as () => unknown).call(ctx);
    return typeof verdict === "boolean" ? verdict : undefined;
  } catch {
    return undefined;
  }
}

function contentQualitySourceLabel(
  marker: ContentQualityToggleState,
  info: ContentQualityCommandInfo,
  globalDefault: boolean | null = null,
): string {
  const globalOn = globalDefault !== null ? globalDefault : info.configEnabled;
  if (marker === "on") return `per-repo marker on · global: ${globalOn ? "on" : "off"}`;
  if (marker === "off") return `per-repo marker off · global: ${globalOn ? "on" : "off"}`;
  if (globalDefault !== null) return `global default ${globalDefault ? "on" : "off"}`;
  return info.configSource;
}

async function runContentQuality(
  args: string,
  ctx: PiCommandContext,
  deps: CommandDeps,
): Promise<void> {
  const cwd = typeof ctx.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
  const raw = args.trim().toLowerCase();
  const tokens = raw.split(/\s+/).filter((token) => token.length > 0);
  if (tokens[0] === "global") {
    const value = tokens[1];
    if (tokens.length !== 2 || (value !== "on" && value !== "off")) {
      oddTrackedNotify(ctx, "content-quality: usage: /content-quality global on|off.", "error");
      return;
    }
    try {
      setGlobalContentQualityDefault(value === "on");
      try {
        const read = await readContentQualityToggle(cwd);
        await deps.onContentQualityToggle?.(cwd, read.state);
      } catch {
        // The global default is written; a failing session refresh must not undo it.
      }
      oddTrackedNotify(ctx, `content-quality: global default ${value}`, "info");
    } catch (err) {
      const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
      oddTrackedNotify(
        ctx,
        `content-quality: the global default could not be changed: ${message}`,
        "error",
      );
    }
    return;
  }
  if (raw === "on" || raw === "off" || raw === "reset") {
    try {
      const result =
        raw === "reset"
          ? await clearContentQualityToggle(cwd)
          : await setContentQualityToggle(cwd, raw);
      if (!result.ok) {
        oddTrackedNotify(ctx, result.message, "error");
        return;
      }
      try {
        await deps.onContentQualityToggle?.(cwd, result.state);
      } catch {
        // The marker is written; a failing session callback must not undo it.
      }
      if (raw === "reset") {
        const info = contentQualityInfoFor(deps, cwd, ctx);
        const globalDefault = readGlobalContentQualityDefault();
        const effective = effectiveHooksEnabled({
          marker: result.state,
          configEnabled: info.configEnabled,
          globalDefault,
        });
        oddTrackedNotify(
          ctx,
          `${result.message} — hooks ${effective ? "on" : "off"} (source: ${contentQualitySourceLabel(result.state, info, globalDefault)})`,
          "info",
        );
        return;
      }
      oddTrackedNotify(ctx, result.message, "info");
    } catch (err) {
      const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
      oddTrackedNotify(
        ctx,
        `content-quality: the toggle could not be changed: ${message}`,
        "error",
      );
    }
    return;
  }
  if (raw !== "" && raw !== "status") {
    oddTrackedNotify(
      ctx,
      `content-quality: unknown option "${args.trim()}". ${CONTENT_QUALITY_USAGE}`,
      "error",
    );
    return;
  }
  try {
    const read = await readContentQualityToggle(cwd);
    if (read.notGit === true) {
      oddTrackedNotify(ctx, "content-quality: not a git repository; nothing was changed", "error");
      return;
    }
    // Status observed the live marker: refresh the running session's cached
    // gate from it (another session may have changed it), so the reported
    // state and the next write's gate always agree. No git spawn happens on
    // the per-tool-result path; this read happens only here.
    try {
      await deps.onContentQualityToggle?.(cwd, read.state);
    } catch {
      // The marker was read; a failing session callback must not hide status.
    }
    const info = contentQualityInfoFor(deps, cwd, ctx);
    const globalDefault = readGlobalContentQualityDefault();
    const effective = effectiveHooksEnabled({
      marker: read.state,
      configEnabled: info.configEnabled,
      globalDefault,
    });
    const sourceLabel = contentQualitySourceLabel(read.state, info, globalDefault);
    const textNotice = `content-quality: hooks ${effective ? "on" : "off"} (source: ${sourceLabel}). Usage: /content-quality on|off|reset|global on|off`;
    // `status` (and a host without a custom UI) keeps today's text notice;
    // with no arguments the selector panel opens in the input slot, like
    // `/odd-tracked`.
    const ui = ctx.ui as unknown as OddTrackedUiShape;
    if (raw === "status" || typeof ui?.custom !== "function") {
      oddTrackedNotify(ctx, textNotice, "info");
      return;
    }
    const custom = ui.custom;
    const helpers = await oddTrackedTuiHelpers();
    const holder: { view: ContentQualityPanelComponent | null } = { view: null };
    let settled = false;
    try {
      // No options object: the panel mounts in the input slot, like `/skills`.
      await custom(
        (hostTui: unknown, theme: unknown, _keybindings: unknown, done: OddTrackedDone) => {
          const finish = (value?: unknown) => {
            if (settled) return;
            settled = true;
            try {
              done(value);
            } catch {
              // A settled panel is not a failed command.
            } finally {
              oddTrackedRepaint(hostTui, true);
            }
          };
          holder.view = createContentQualityPanel({
            status: {
              effective: effective ? "on" : "off",
              source: sourceLabel,
              marker: read.state,
            },
            theme,
            helpers: helpers as never,
            rowsAvailable: () => panelRowsForTerminal(hostTui),
            requestRender: () => oddTrackedRepaint(hostTui),
            onClose: () => finish(undefined),
            applyAction: async (action) => {
              try {
                const result = await setContentQualityToggle(cwd, action);
                if (!result.ok) {
                  return { ok: false, message: result.message, kind: "error" as const };
                }
                try {
                  await deps.onContentQualityToggle?.(cwd, result.state);
                } catch {
                  // The marker is written; a failing session callback must not undo it.
                }
                return { ok: true, message: result.message, kind: "info" as const };
              } catch (err) {
                const message = String(
                  (err && (err as { message?: unknown }).message) || err,
                ).split("\n")[0];
                return {
                  ok: false,
                  message: `content-quality: the toggle could not be changed: ${message}`,
                  kind: "error" as const,
                };
              }
            },
            applyGlobalAction: async (action) => {
              try {
                setGlobalContentQualityDefault(action === "on");
                try {
                  const read = await readContentQualityToggle(cwd);
                  await deps.onContentQualityToggle?.(cwd, read.state);
                } catch {
                  // The global default is written; a failing session refresh must not undo it.
                }
                return {
                  ok: true,
                  message: `content-quality: global default ${action}`,
                  kind: "info" as const,
                };
              } catch (err) {
                const message = String(
                  (err && (err as { message?: unknown }).message) || err,
                ).split("\n")[0];
                return {
                  ok: false,
                  message: `content-quality: the global default could not be changed: ${message}`,
                  kind: "error" as const,
                };
              }
            },
            clearOverride: async () => {
              try {
                const result = await clearContentQualityToggle(cwd);
                if (!result.ok) {
                  return { ok: false, message: result.message, kind: "error" as const };
                }
                try {
                  await deps.onContentQualityToggle?.(cwd, result.state);
                } catch {
                  // The marker is gone; a failing session callback must not undo it.
                }
                const info = contentQualityInfoFor(deps, cwd, ctx);
                const globalDefault = readGlobalContentQualityDefault();
                const effective = effectiveHooksEnabled({
                  marker: result.state,
                  configEnabled: info.configEnabled,
                  globalDefault,
                });
                return {
                  ok: true,
                  message: `${result.message} — hooks ${effective ? "on" : "off"} (source: ${contentQualitySourceLabel(result.state, info, globalDefault)})`,
                  kind: "info" as const,
                };
              } catch (err) {
                const message = String(
                  (err && (err as { message?: unknown }).message) || err,
                ).split("\n")[0];
                return {
                  ok: false,
                  message: `content-quality: the override could not be cleared: ${message}`,
                  kind: "error" as const,
                };
              }
            },
            notify: (message, kind) => oddTrackedNotify(ctx, message, kind ?? "info"),
          });
          return holder.view;
        },
      );
    } catch (err) {
      const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
      oddTrackedNotify(ctx, `content-quality: the panel could not open: ${message}`, "error");
    } finally {
      try {
        holder.view?.dispose();
      } catch {
        // Disposal is best-effort on the way out.
      }
    }
  } catch (err) {
    const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
    oddTrackedNotify(ctx, `content-quality: status could not be read: ${message}`, "error");
  }
}

async function runStatus(_args: string, ctx: PiCommandContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  ctx.ui.notify(diagnosticsLines(state).join("\n"), "info");
}

const COMMANDS: Readonly<
  Record<
    string,
    {
      description: string;
      handler: (args: string, ctx: PiCommandContext, deps: CommandDeps) => Promise<unknown>;
    }
  >
> = {
  workspace: { description: "List and manage isolated workspaces", handler: runWorkspace },
  "workspace-status": {
    description: "Show the pi-workspaces diagnostics report",
    handler: runStatus,
  },
  "odd-tracked": {
    description:
      "Toggle whether odd/ is versioned in this repository via a local info/exclude rule (never edits .gitignore)",
    handler: (args, ctx) => runOddTracked(args, ctx),
  },
  "pr-strategy": {
    description:
      "Select the pr-strategy mode pr_publish honours (ask, single-pr, stacked-main, feature-main); /pr-strategy <mode> applies directly",
    handler: (args, ctx) => runPrStrategy(args, ctx),
  },
  "content-quality": {
    description:
      "Toggle automatic comment feedback hooks for this repository via a local info/exclude marker (or on|off|reset|status direct modes); skill and comments_audit always work",
    handler: (args, ctx, deps) => runContentQuality(args, ctx, deps),
  },
};

/**
 * Register every workspace command (and the `alt+e` shortcut) on a Pi host. The deps are
 * captured once here and shared by every handler this call registers; registering again
 * on the same host registers the full set again.
 */
export function registerWorkspaceCommands(host: PiHost, deps: CommandDeps): void {
  const resolved: CommandDeps = {
    state: deps.state,
    ...(deps.contentQualityInfo !== undefined
      ? { contentQualityInfo: deps.contentQualityInfo }
      : {}),
    ...(deps.onContentQualityToggle !== undefined
      ? { onContentQualityToggle: deps.onContentQualityToggle }
      : {}),
  };
  for (const [name, definition] of Object.entries(COMMANDS)) {
    const command: PiCommandDefinition = {
      description: definition.description,
      // The host type is void, but a handler may return its status text for
      // hosts without a ui channel (round 7); the cast keeps that runtime
      // result reachable instead of discarding it.
      handler: ((args, ctx) =>
        definition.handler(args, ctx, resolved)) as PiCommandDefinition["handler"],
    };
    host.registerCommand(name, command);
  }
  // The shortcut handler has no `switchSession`, so it runs the command, which does.
  host.registerShortcut?.("alt+e", {
    description: "Open the pi-workspaces manager",
    handler: () => {
      // Looking never waits for the turn. The manager refuses the two actions that would replace
      // the conversation while one is running, and nothing else needs the host to be idle.
      host.sendUserMessage("/workspace", { expandPromptTemplates: true });
    },
  });
}

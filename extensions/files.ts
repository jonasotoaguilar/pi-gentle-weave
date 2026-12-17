// The file picker as its own extension: the `/files` command and the `alt+p` key that runs it.
//
// Ported from `pi-odd-workspace/extensions/files.ts`. Pi loads each entry as an independent module
// instance, so this entry owns the panel surface and reaches the pure modules under `lib/files/`
// directly. The Git reads go through this package's own async runner and repository/worktree
// helpers instead of the source package's `libRequire` seam.
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isLiveGitRecord, notGitRepositoryLine } from "../lib/extension-support/checkouts.ts";
import { toolCwd } from "../lib/extension-support/context.ts";
import {
  filesAgentSeam,
  filesCloseOverlay,
  filesRepaint,
  filesSettle,
  filesTerminalRows,
  filesTuiHelpers,
  filesSessionWorktreeRoots as sessionWorktreeRootsOf,
} from "../lib/extension-support/files-seams.ts";
import { openExternalSuspended } from "../lib/extension-support/host-terminal.ts";
import {
  createAddedLineRanges,
  listRepositoryEntries,
  readFilePreview,
} from "../lib/files/files-index.ts";
import { formatFileInsertion, formatFileNotes } from "../lib/files/files-insert.ts";
import { createFilesPickerView } from "../lib/files/files-picker-view.ts";
import { LOCAL_MAIN, loadScopeDetail, REMOTE_MAIN } from "../lib/files/files-scope-detail.ts";
import { createFilesScopeView } from "../lib/files/files-scope-view.ts";
import { resolveRepository } from "../lib/git/repository.ts";
import { runGit } from "../lib/git/runner.ts";
import { listWorktrees } from "../lib/git/worktrees.ts";
import { openExternal } from "../lib/shared/open-external.ts";

// The file picker over one checkout of this clone.
//
// The command JOINS the modules that already own each half and decides nothing
// they own: `lib/files/files-index.ts` lists Git's files with their change state and
// reads one bounded preview, `lib/files/files-orders.ts` builds the three orders,
// `lib/files/files-preview.ts` paints the preview pane's cells, `lib/files/files-insert.ts`
// formats the text Enter pastes, `lib/files/files-scope-detail.ts` reads the scope's
// Git facts, and `lib/files/files-scope-view.ts` / `lib/files/files-picker-view.ts` paint the
// two overlays. This front resolves the scopes from the repository's worktrees and
// session registrations, mounts the two overlays, pastes the insertion and hands the
// terminal to the editor.
//
// Read-only: every child is this package's async runner, so nothing is spawned
// synchronously and nothing blocks the host event loop. The panel writes nothing; the
// only child it starts is the editor `ctrl+e` asks for.

// There is no picker without an overlay, and this package offers no
// second surface in its place, so the one line says exactly that.
const FILES_NO_UI_LINE = "files: the file picker needs an interactive session with overlay support";

// The session entry type Gentle Shell and pi-workspaces register a worktree with.
const SESSION_WORKTREE_CUSTOM_TYPE = "gentle-pi.session-worktree/v1";

// Two overlay shapes. The scope step is the small single-choice card; the
// picker takes the whole terminal's height budget (Pi truncates an overlay's rows
// from the bottom, so a smaller percentage would drop the footer line) and the
// width two panes need.
const FILES_SCOPE_OVERLAY = Object.freeze({
  overlay: true,
  overlayOptions: Object.freeze({ anchor: "center", width: "70%", minWidth: 60, maxHeight: "85%" }),
});
const FILES_PICKER_OVERLAY = Object.freeze({
  overlay: true,
  overlayOptions: Object.freeze({
    anchor: "center",
    width: "85%",
    minWidth: 76,
    maxHeight: "100%",
  }),
});

// The one runner shape the files modules take: `run(args, { cwd, timeoutMs })`
// over ONE fixed argv array and the package's bounded async runner, so no caller
// builds a shell string and no read blocks the host event loop.
interface FilesRunnerOptions {
  cwd?: unknown;
  timeoutMs?: unknown;
}

interface FilesGitResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut?: true;
}

type FilesRunner = (args: string[], options?: FilesRunnerOptions) => Promise<FilesGitResult>;

const _GIT_TIMEOUT_MS = 15_000;

function filesRunner(): FilesRunner {
  return async (args: string[], options?: FilesRunnerOptions) => {
    const opts: FilesRunnerOptions = options !== null && typeof options === "object" ? options : {};
    const cwd = typeof opts.cwd === "string" ? opts.cwd : process.cwd();
    const read = runGit(cwd, args, { allowFailure: true }).then(
      (result): FilesGitResult => ({
        status: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      }),
      (error: unknown): FilesGitResult => ({
        status: -1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      }),
    );
    const timeoutMs = Number(opts.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return read;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<FilesGitResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({ status: -1, stdout: "", stderr: "", timedOut: true });
      }, timeoutMs);
    });
    try {
      return await Promise.race([read, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

// One worktree as Git's listing reports it, narrowed to the two fields these rows read. A record
// that is not live has no `path`, which is what `isLiveGitRecord` decides.
interface FilesWorktreeRecord {
  path: string;
  branch?: string | null;
}

interface FilesCheckouts {
  repo: { root?: string };
  mainRoot: string;
  mainBranch: string | null;
  entries: FilesWorktreeRecord[];
}

// One row of the scope step, and what resolves a scope's Git facts onto it.
interface FilesScopeDetail {
  comparison?: unknown;
  changedFiles?: number;
  lastModifiedMs?: number;
}

interface FilesScopeRow {
  root: string;
  kind: string;
  label: string;
  base?: string | null;
  detail?: FilesScopeDetail;
  changedFiles?: number;
  lastModifiedMs?: number;
}

interface FilesScopeFacts {
  changedFiles?: number;
  lastModifiedMs?: number;
  detail?: {
    comparison?: string;
    ahead?: number;
    behind?: number;
    lastCommitSubject?: string;
    changedFiles?: number;
    lastModifiedMs?: number;
  };
}

// What the picker asks of the host: the context that runs the command, whose UI owns the two
// overlays, the report line and the editor paste.
type FilesNotify = (text: string, level?: string) => void;

type FilesOverlayCustom = (
  factory: (hostTui: unknown, theme: unknown, keybindings: unknown, done: unknown) => unknown,
  overlay: unknown,
) => Promise<unknown>;

export interface FilesUi {
  notify?: FilesNotify;
  pasteToEditor?: (text: string) => void;
  custom?: FilesOverlayCustom;
}

export interface FilesCommandContext {
  ui?: FilesUi;
  sessionManager?: unknown;
  cwd?: string;
}

export type FilesCommandHandler = (args: string, ctx: FilesCommandContext) => Promise<void>;

interface FilesHost {
  registerCommand?: (
    name: string,
    command: { description: string; handler: FilesCommandHandler },
  ) => void;
  registerShortcut?: (
    key: string,
    options: { description: string; handler: (...args: unknown[]) => void },
  ) => void;
}

interface FilesPickerInput {
  scope: FilesScopeRow;
  cwd: string;
  helpers: Record<string, unknown>;
  notify: FilesNotify | null;
}

/**
 * The checkouts Git reports for this clone — the principal checkout and
 * the whole live listing behind it. Which of them the step offers by DEFAULT is
 * the session's own business, not this package's (`filesSessionScopes`): a
 * worktree this package created for some ODD is not necessarily one this session
 * works in, and that difference is exactly what `a` is for. `repo.root` is the
 * session's own checkout, whichever worktree it is. The reads are the awaited
 * ones, so opening the picker never freezes the session.
 */
async function filesCheckouts(cwd: string): Promise<FilesCheckouts> {
  const repo = await resolveRepository(cwd);
  let entries: FilesWorktreeRecord[] = [];
  try {
    entries = await listWorktrees(cwd);
  } catch {
    entries = [];
  }
  const main = entries[0];
  let mainRoot =
    main && typeof main.path === "string" && main.path.length > 0 ? main.path : repo.primaryPath;
  try {
    mainRoot = fs.realpathSync(mainRoot);
  } catch {
    // Git's own spelling is all it answered.
  }
  // The branch a worktree's badges are measured against is the branch the
  // PRINCIPAL checkout has, whatever it is called — a repository on `master`
  // must not end up comparing against a `main` that does not exist.
  const mainBranch =
    main && typeof main.branch === "string" && main.branch.length > 0 ? main.branch : null;
  return { repo: { root: repo.topLevel }, mainRoot, mainBranch, entries };
}

// The ODD directory IS a checkout's identity in this package,
// so a worktree row reads `<odd> · <branch>`; a detached checkout names no branch
// and keeps just its directory.
function filesWorktreeLabel(root: string, branch: string | null | undefined) {
  const name = path.basename(root);
  return typeof branch === "string" && branch.length > 0 ? `${name} · ${branch}` : name;
}

/** The canonical spelling of a path, or the one Git answered when it cannot be resolved. */
function filesCanonicalPath(value: string) {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

/** Child worktree paths recorded by the workspace registry (delegated workers/verify). */
function filesWorkerChildPaths(): Set<string> {
  const children = new Set<string>();
  try {
    const override = process.env.PI_WORKSPACES_STATE_DIR;
    const stateDir =
      override !== undefined && override !== ""
        ? override
        : path.join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".pi", "workspaces");
    const dbPath = path.join(stateDir, "registry.db");
    if (!fs.existsSync(dbPath)) return children;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT path FROM workspaces WHERE parent_workspace_id IS NOT NULL OR kind IN ('worker', 'verify')",
        )
        .all() as Array<{ path?: unknown }>;
      for (const row of rows) {
        if (typeof row.path === "string" && row.path.length > 0) {
          children.add(filesCanonicalPath(row.path));
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // A missing or older registry has no child identities: nothing is hidden by path name.
  }
  return children;
}

/**
 * Every worktree of the clone, minus its principal checkout — the list
 * `a` toggles to. Root workspaces/worktrees are always included; isolated worker
 * children only when registered in this session, so unregistered children stay
 * out. Discovered from Git's own `git worktree list --porcelain` listing and kept
 * by the SAME liveness rule the default list uses, so a record whose directory
 * is gone is never offered.
 */
function filesAllWorktrees(
  checkouts: FilesCheckouts,
  registeredRoots: readonly string[],
): FilesScopeRow[] {
  const registered = new Set(
    registeredRoots
      .filter((root): root is string => typeof root === "string" && root.length > 0)
      .map(filesCanonicalPath),
  );
  const workerChildren = filesWorkerChildPaths();
  const seen = new Set([filesCanonicalPath(checkouts.mainRoot)]);
  const others: FilesScopeRow[] = [];
  for (const entry of checkouts.entries) {
    if (!isLiveGitRecord(entry, checkouts.repo.root)) continue;
    const canonical = filesCanonicalPath(entry.path);
    if (seen.has(canonical)) continue;
    if (workerChildren.has(canonical) && !registered.has(canonical)) continue;
    seen.add(canonical);
    others.push({
      root: entry.path,
      kind: "worktree",
      label: filesWorktreeLabel(entry.path, entry.branch),
      base: checkouts.mainBranch,
    });
  }
  return others;
}

/**
 * The ONE ref a worktree's committed work is measured against — the
 * branch the PRINCIPAL checkout has, whatever it is called (`master` in a
 * `master` repository), so a worktree is never diffed against a `main` that is
 * not the comparison. Both the badges and the scope's `↑`/`↓` line read this
 * value, so the count the step paints and the marks the picker paints can never
 * name two branches. `undefined` means "this scope reads no commits": the
 * principal checkout's badges are its own uncommitted work.
 */
function filesComparison(scope: FilesScopeRow | null | undefined): string | undefined {
  if (scope?.kind !== "worktree") return undefined;
  // The principal checkout's own branch when Git reported one, and the package's
  // conventional `main` when the principal checkout is detached.
  return typeof scope.base === "string" && scope.base.length > 0 ? scope.base : LOCAL_MAIN;
}

/**
 * The two numbers a scope row and its detail line show. The uncommitted set
 * is the picker's own listing (`state !== "clean"`) and its newest mtime is "the
 * age of the last modification"; the line above the footer is
 * `lib/files/files-scope-detail.ts`, measured against the SAME ref the scope's badges
 * came from (`filesComparison`): the principal checkout's own branch for every
 * worktree, and the remote branch the principal checkout tracks for the `main`
 * row. A read that failed leaves its fields absent, so the step paints less
 * instead of claiming a zero nobody measured.
 */
async function filesScopeFacts(run: FilesRunner, scope: FilesScopeRow): Promise<FilesScopeRow> {
  const facts: FilesScopeFacts = {};
  try {
    // ONE comparison for this scope, resolved once and handed to BOTH reads: the
    // badges below and the detail line after them describe the same branch.
    const comparison = filesComparison(scope);
    const listing = await listRepositoryEntries({
      run,
      cwd: scope.root,
      ...(comparison === undefined ? {} : { comparison }),
    });
    if (listing && listing.ok === true && "entries" in listing && Array.isArray(listing.entries)) {
      let changed = 0;
      let newest: number | undefined;
      for (const entry of listing.entries) {
        if (!entry || entry.state === "clean") continue;
        changed += 1;
        const mtime = Number(entry.mtimeMs);
        if (Number.isFinite(mtime) && (newest === undefined || mtime > newest)) newest = mtime;
      }
      facts.changedFiles = changed;
      if (newest !== undefined) facts.lastModifiedMs = newest;
    }
    const loaded = await loadScopeDetail({
      run,
      cwd: scope.root,
      // A worktree measures against the very ref its badges came from; the
      // principal checkout, whose badges are its uncommitted work, measures
      // against the remote branch it tracks.
      comparison: comparison === undefined ? REMOTE_MAIN : comparison,
    });
    // The view paints the count and the age out of `detail`, and orders the rows
    // by the scope's own `lastModifiedMs`, so both carry the same numbers.
    facts.detail = {
      ...(loaded !== null && typeof loaded === "object" ? loaded : {}),
      ...facts,
    };
  } catch {
    facts.detail = {};
  }
  return { ...scope, ...facts };
}

/**
 * The DEFAULT rows of the scope step — `main`, the session's own checkout
 * (deduplicated when it IS `main`) and the worktrees this session registered,
 * each only while it is still live. A worktree this package created for another
 * ODD is NOT one of them: that is `a`'s list (`filesAllWorktrees`), and keeping the
 * two apart is the rule. Every root keeps the spelling Git's listing gave it when
 * Git lists it, which is the spelling the `a` list carries, so a scope both lists
 * hold is the same scope to the view's cursor.
 */
function filesSessionScopes(
  checkouts: FilesCheckouts,
  cwd: string,
  registeredRoots: unknown,
): FilesScopeRow[] {
  const byCanonical = new Map<string, FilesWorktreeRecord>();
  for (const entry of Array.isArray(checkouts.entries) ? checkouts.entries : []) {
    if (!entry || typeof entry.path !== "string" || entry.path.length === 0) continue;
    const canonical = filesCanonicalPath(entry.path);
    if (!byCanonical.has(canonical)) byCanonical.set(canonical, entry);
  }
  const seen = new Set([filesCanonicalPath(checkouts.mainRoot)]);
  const sessionRoot =
    typeof checkouts.repo.root === "string" && checkouts.repo.root.length > 0
      ? checkouts.repo.root
      : cwd;
  const scopes: FilesScopeRow[] = [{ root: checkouts.mainRoot, kind: "main", label: "main" }];
  for (const root of [sessionRoot, ...(Array.isArray(registeredRoots) ? registeredRoots : [])]) {
    if (typeof root !== "string" || root.length === 0) continue;
    const canonical = filesCanonicalPath(root);
    if (seen.has(canonical)) continue;
    const listed = byCanonical.get(canonical);
    const entry = listed === undefined ? { path: root } : listed;
    if (!isLiveGitRecord(entry, checkouts.repo.root)) continue;
    seen.add(canonical);
    scopes.push({
      root: entry.path,
      kind: "worktree",
      label: filesWorktreeLabel(entry.path, entry.branch),
      base: checkouts.mainBranch,
    });
  }
  return scopes;
}

/**
 * The two lists the scope step offers. `registered` is the default — `main`, the
 * session's own checkout and the worktrees this session registered through
 * `worktree_register` (`filesSessionScopes`) — and it is read HERE, before the
 * step opens, because the step paints it on its first frame. `all` is every
 * worktree of the clone Git's listing reports, which is what `a` alone switches to,
 * and it is handed over as a LOADER, not a list: it costs two bounded Git reads
 * per checkout, and the step asks for it the first time `a` is pressed.
 *
 * The loader reuses the `checkouts` document read above, so widening never runs
 * `filesCheckouts` again. What it remembers is a SUCCESSFUL answer, for this open
 * only: a failed read is not kept, so the next press reads again instead of
 * replaying one rejection for the rest of the open.
 */
async function filesScopeLists(cwd: string, ctx: FilesCommandContext | null | undefined) {
  const checkouts = await filesCheckouts(cwd);
  const run = filesRunner();
  const read = (scope: FilesScopeRow) => filesScopeFacts(run, scope);
  // The session's registered worktrees, through the shared reader.
  const registeredRoots = sessionWorktreeRootsOf(ctx, SESSION_WORKTREE_CUSTOM_TYPE);
  const registered = await Promise.all(
    filesSessionScopes(checkouts, cwd, registeredRoots).map((scope) => read(scope)),
  );
  let all: FilesScopeRow[] | null = null;
  const loadAll = async () => {
    if (all !== null) return all;
    const scopes = await Promise.all([
      read({ root: checkouts.mainRoot, kind: "main", label: "main" }),
      ...filesAllWorktrees(checkouts, registeredRoots).map((scope) => read(scope)),
    ]);
    all = scopes;
    return scopes;
  };
  return { registered, all: loadAll };
}

/**
 * Enter's payload. The insertion form is `lib/files/files-insert.ts`'s alone
 * (`@` plus the path from the session cwd for a file of this checkout, the real
 * absolute path for any other checkout), it goes into the editor through the
 * host's own paste seam, and NOTHING is sent: the message stays unsent.
 *
 * The picker hands over ONE object — `{ paths, notes }`. A send that carries
 * no note at all keeps the plain `@path @path` insertion; one that carries a
 * fragment or a comment emits the ordered per-file listing instead, formatted by
 * `formatFileNotes`.
 */
function filesInsert(
  ctx: FilesCommandContext,
  scope: FilesScopeRow,
  cwd: string,
  request: unknown,
  notify: FilesNotify | null,
) {
  const payload = (request !== null && typeof request === "object" ? request : {}) as {
    paths?: unknown;
    notes?: unknown;
  };
  const paths = Array.isArray(payload.paths) ? payload.paths : [];
  const notes = Array.isArray(payload.notes) ? payload.notes : [];
  const scopeInfo = { root: scope.root, kind: scope.kind, cwd };
  const text =
    notes.length > 0
      ? formatFileNotes(paths, notes, scopeInfo)
      : formatFileInsertion(paths, scopeInfo);
  if (text.length === 0) return;
  try {
    if (ctx.ui && typeof ctx.ui.pasteToEditor === "function") {
      ctx.ui.pasteToEditor(text);
      return;
    }
  } catch {
    // Fall through to the honest line: the text never reached the editor.
  }
  if (notify) notify(`files: the editor did not accept the insertion: ${text}`, "warning");
}

/**
 * The editor handoff. The picker repaints nothing on the way out (its own
 * `finish` guarantees that), and this stops the terminal BEFORE the editor takes
 * it — the same suspend/resume the odd viewer uses — so no frame is torn and the
 * one full repaint happens after the editor EXITS. The opener is the shared
 * `lib/shared/open-external.ts` one, so a missing $VISUAL/$EDITOR is its own sentence,
 * reported here.
 */
async function filesOpenEditor(hostTui: unknown, absolutePath: string, notify: FilesNotify | null) {
  let result: { ok?: boolean; error?: unknown } | undefined;
  try {
    result = await openExternalSuspended(hostTui, absolutePath, { openExternal });
  } catch (err) {
    result = {
      ok: false,
      error: (err && (err as { message?: unknown }).message) || String(err),
    };
  }
  if (result && result.ok === true) return;
  if (notify) notify(`files: ${result?.error || "cannot open the editor"}`, "warning");
}

/** The picker overlay over one resolved scope. */
async function mountFilesPicker(
  ctx: FilesCommandContext,
  custom: FilesOverlayCustom,
  input: FilesPickerInput,
) {
  const run = filesRunner();
  const agent = await filesAgentSeam();
  const scope = input.scope;
  // The ONE comparison this scope is measured against, read from the same
  // `detail.comparison` the footer's `↑n <branch>` names and the view gates the
  // band on: `filesComparison` for a worktree, and the remote branch the principal
  // checkout tracks (what `filesScopeFacts` reads its detail with) for the default
  // scope, whose badges are its own uncommitted work. The band and the badge line
  // therefore never name two different commits.
  const rawComparison =
    scope?.detail && typeof scope.detail === "object" ? scope.detail.comparison : undefined;
  const scopeComparison = typeof rawComparison === "string" ? rawComparison : undefined;
  // The terminal is handed over in the one order that keeps the close repaint
  // working: the overlay settles FIRST (`ctrl+e` only RECORDS the file here), so
  // the forced close repaint lands on a live terminal, and the editor starts
  // afterwards, when `ctx.ui.custom` has resolved. The view is disposed in the same
  // `finally` that follows the handoff, so no path leaves it alive.
  let hostTui: unknown = null;
  let view: { dispose?: () => void } | null = null;
  let openPath: string | null = null;
  const disposeView = () => {
    const created = view;
    view = null;
    if (created === null || typeof created.dispose !== "function") return;
    try {
      created.dispose();
    } catch {
      // A view that cannot clean up is not a failed command.
    }
  };
  try {
    await custom((tui: unknown, theme: unknown, _keybindings: unknown, done: unknown) => {
      hostTui = tui;
      const close = filesCloseOverlay(tui, done);
      view = createFilesPickerView({
        theme,
        helpers: input.helpers,
        rowsAvailable: () => filesTerminalRows(tui),
        scope,
        cwd: input.cwd,
        // The listing and the preview are the reader's own, read from the scope
        // root rather than the session cwd: the picker browses another checkout.
        loadEntries: () => {
          const comparison = filesComparison(scope);
          return listRepositoryEntries({
            run,
            cwd: scope.root,
            ...(comparison === undefined ? {} : { comparison }),
          });
        },
        loadPreview: (relative: string) => readFilePreview(scope.root, relative),
        // One reader per open, so the merge base is resolved once (lazily, on
        // the first changed file) and every band is measured from that fixed point.
        loadAddedRanges: createAddedLineRanges({
          run,
          cwd: scope.root,
          ...(scopeComparison === undefined ? {} : { comparison: scopeComparison }),
        }),
        ...(agent.highlight === undefined ? {} : { highlight: agent.highlight }),
        ...(agent.languageForPath === undefined ? {} : { languageForPath: agent.languageForPath }),
        // The picker answers one `{ paths, notes }` object, never a bare path
        // list, so a send that holds a fragment or a comment becomes the ordered
        // per-file listing.
        onInsert: (request: unknown) => filesInsert(ctx, scope, input.cwd, request, input.notify),
        // Record only. Spawning here would stop the terminal before the
        // overlay settled, which is the wrong order.
        onOpen: (relative: string) => {
          openPath = relative;
        },
        onClose: () => close(null),
        requestRender: () => filesRepaint(tui),
      });
      return view;
    }, FILES_PICKER_OVERLAY);
    if (openPath !== null && hostTui !== null) {
      // The file's real absolute path, never the repository-relative one: the
      // editor is a plain child process and knows no checkout.
      await filesOpenEditor(hostTui, path.join(scope.root, openPath), input.notify);
    }
  } finally {
    // Insert, `esc` and the editor path all land here; the view never outlives it.
    disposeView();
  }
}

async function executeFiles(
  rawArgs: string | undefined,
  ctx: FilesCommandContext | null | undefined,
) {
  const ui = ctx === null || ctx === undefined ? null : (ctx.ui ?? null);
  const notify: FilesNotify | null =
    ui !== null && typeof ui.notify === "function"
      ? (text: string, level?: string) => {
          try {
            ui.notify?.(text, level);
          } catch {
            // A dead UI never fails the command.
          }
        }
      : null;
  const raw = String(rawArgs ?? "").trim();
  if (raw !== "") {
    if (notify) notify(`Unknown option "${raw}". Use /files with no argument.`, "error");
    return;
  }
  // Without an overlay there is no picker to paint, and the one line says
  // so instead of opening a second surface or throwing into the host.
  if (!ctx?.ui || typeof ctx.ui.custom !== "function") {
    if (notify) notify(FILES_NO_UI_LINE, "info");
    return;
  }
  // Held from the narrowed seam: an `await` between here and the overlay would lose the narrowing.
  const custom = ctx.ui.custom;
  const cwd = toolCwd(ctx);
  let lists: { registered: FilesScopeRow[]; all: () => Promise<FilesScopeRow[]> };
  try {
    lists = await filesScopeLists(cwd, ctx);
  } catch (err) {
    const message = String((err && (err as { message?: unknown }).message) || err);
    if (notify) {
      notify(
        /not a git repository/i.test(message) ? notGitRepositoryLine(cwd) : `files: ${message}`,
        "info",
      );
    }
    return;
  }
  const helpers = await filesTuiHelpers();
  // The checkout selector opens on EVERY invocation, the session's own
  // checkout included and even when nothing is registered — `a` widens it to
  // every worktree of the clone. Only the default rows are resolved above; the
  // wider list is the loader this step asks for when `a` is first pressed, so the
  // first frame never waits for it.
  const picked = (await custom(
    (hostTui: unknown, theme: unknown, _keybindings: unknown, done: unknown) =>
      createFilesScopeView({
        scopes: lists.registered,
        loadAllScopes: lists.all,
        theme,
        helpers,
        rowsAvailable: () => filesTerminalRows(hostTui),
        // The step answers the ORIGINAL scope object, which is what the picker
        // then lists: nothing is re-resolved from a label or a path.
        onSelect: (chosen: unknown) => filesSettle(done, chosen),
        onClose: () => filesSettle(done, null),
        requestRender: () => filesRepaint(hostTui),
      }),
    FILES_SCOPE_OVERLAY,
  )) as FilesScopeRow | null | undefined;
  // The `esc` path closes the step and opens nothing else.
  if (!picked) return;
  await mountFilesPicker(ctx, custom, { scope: picked, cwd, helpers, notify });
}

/** Internal target entry point: open the picker over one worktree path, bypassing `/files`'s scope step. */
async function openFilesTarget(
  raw: string,
  ctx: FilesCommandContext,
  notify: FilesNotify | null,
): Promise<void> {
  if (!ctx.ui || typeof ctx.ui.custom !== "function") {
    if (notify) notify(FILES_NO_UI_LINE, "info");
    return;
  }
  const custom = ctx.ui.custom;
  const cwd = toolCwd(ctx);
  const checkouts = await filesCheckouts(cwd);
  const canonical = filesCanonicalPath(raw);
  const mainCanonical = filesCanonicalPath(checkouts.mainRoot);
  const entry = checkouts.entries.find((item) => filesCanonicalPath(item.path) === canonical);
  if (canonical !== mainCanonical && entry === undefined) {
    if (notify) notify(`Unknown option "${raw}". Use /files with no argument.`, "error");
    return;
  }
  const scope: FilesScopeRow =
    canonical === mainCanonical
      ? { root: checkouts.mainRoot, kind: "main", label: "main", base: checkouts.mainBranch }
      : {
          root: entry?.path ?? raw,
          kind: "worktree",
          label: filesWorktreeLabel(entry?.path ?? raw, entry?.branch),
          base: checkouts.mainBranch,
        };
  const run = filesRunner();
  const facts = await filesScopeFacts(run, scope);
  const helpers = await filesTuiHelpers();
  await mountFilesPicker(ctx, custom, { scope: facts, cwd, helpers, notify });
}

/** Open `/files` directly on one worktree path, used by the candidate-inspect action. */
export async function openFilesAt(target: string, ctx: FilesCommandContext): Promise<void> {
  const ui = ctx?.ui ?? null;
  const notify: FilesNotify | null =
    ui !== null && typeof ui.notify === "function"
      ? (text: string, level?: string) => {
          try {
            ui.notify?.(text, level);
          } catch {
            // A dead UI never fails the action.
          }
        }
      : null;
  const raw = String(target ?? "").trim();
  if (raw === "" || !path.isAbsolute(raw) || !fs.existsSync(raw)) {
    if (notify) {
      notify(
        `files: candidate worktree ${raw === "" ? "(unknown)" : raw} is no longer available; nothing was opened.`,
        "info",
      );
    }
    return;
  }
  try {
    await openFilesTarget(raw, ctx, notify);
  } catch (err) {
    const message = String((err && (err as { message?: unknown }).message) || err);
    if (notify) notify(`files: the picker could not open: ${message}`, "error");
  }
}

// The handler `/files` registered, kept so the bound shortcut runs the SAME path
// — a key and its command can never drift apart. `null` until the command is
// registered.
let filesCommandHandler: FilesCommandHandler | null = null;

// Browse one checkout's files, insert the chosen paths into the editor, open one
// in $EDITOR. A handler that threw would break the host's command dispatch, so the
// one unexpected failure is reported as a line.
function registerFilesCommand(pi: FilesHost | null | undefined) {
  if (typeof pi?.registerCommand !== "function") return;
  const handler = async (args: string | undefined, ctx: FilesCommandContext) => {
    try {
      await executeFiles(args, ctx);
    } catch (err) {
      const notify = ctx?.ui && typeof ctx.ui.notify === "function" ? ctx.ui.notify : undefined;
      if (typeof notify !== "function") return;
      const message = String((err && (err as { message?: unknown }).message) || err).split("\n")[0];
      try {
        notify(`files: the picker could not open: ${message}`, "error");
      } catch {
        // A dead UI never turns a failed open into a throw.
      }
    }
  };
  pi.registerCommand("files", {
    description:
      "Browse one checkout's files with a live preview: enter inserts the paths, ctrl+e opens $EDITOR",
    handler,
  });
  filesCommandHandler = handler;
}

// The file picker's ONE key, bound directly on the host's own seam once, at extension load: that is
// the whole registration the key makes, and `/files` itself stays a command.

// The env name follows Gentle Shell's own convention (`GENTLE_PI_COMMANDS_KEY`,
// `GENTLE_PI_AGENTS_VIEW_KEY`); the default is a convenience, never a
// requirement: `/files` stays reachable as a command with no key at all.
const FILES_KEYMAP_ENV = "GENTLE_PI_FILES_KEY";
// `alt+p`, the human's own call. The former default key conflicts with
// `tui.editor.cursorWordRight` (its third default alias); `alt+p` is
// unclaimed on Linux and macOS, where `app.model.cycleBackward` is `shift+ctrl+p`,
// and is that action's key only on Windows and WSL.
const FILES_KEYMAP_DEFAULT = "alt+p";
const FILES_SHORTCUT_DESCRIPTION =
  "Open the file picker: enter inserts the paths, ctrl+e opens $EDITOR";

// The environment's key when it holds a non-empty one, the default otherwise.
function filesShortcutKey() {
  const configured = process.env[FILES_KEYMAP_ENV];
  if (typeof configured === "string") {
    const trimmed = configured.trim();
    if (trimmed !== "") return trimmed;
  }
  return FILES_KEYMAP_DEFAULT;
}

// Bound ONCE, at extension load. A host with no `registerShortcut`, a host
// that throws from it and a host that took no `files` command are the same
// silence: no key, no message, nothing else touched.
function bindFilesShortcut(pi: FilesHost | null | undefined) {
  try {
    if (typeof pi?.registerShortcut !== "function") return;
    const handler = (...args: unknown[]) => {
      const run = filesCommandHandler;
      if (typeof run !== "function") return;
      // The host hands a shortcut the session context; the command's own handler
      // is the ONE implementation, invoked with no argument (exactly `/files`).
      const ctx = (args.length > 0 ? args[args.length - 1] : undefined) as
        | FilesCommandContext
        | undefined;
      try {
        void run("", ctx as FilesCommandContext);
      } catch {
        // A key never breaks the host.
      }
    };
    pi.registerShortcut(filesShortcutKey(), {
      description: FILES_SHORTCUT_DESCRIPTION,
      handler,
    });
  } catch {
    // The key is a convenience: a host that refuses it never breaks this extension.
  }
}

// The picker's whole registration: the command, then the key that runs it. The key is bound through
// `filesCommandHandler`, so it is bound after the command exists and after nothing else.
function registerFilesSurface(pi: FilesHost) {
  registerFilesCommand(pi);
  bindFilesShortcut(pi);
}

export default function filesExtension(pi: FilesHost) {
  registerFilesSurface(pi);
}

/**
 * Interactive `/workspace` component (PRD 4.6).
 *
 * Keyboard-only two-pane manager: the left pane lists persistent workspaces, the right pane lists
 * the root conversations of the focused workspace with its details above them. Focus decides the
 * action bar. Nothing mutates on selection alone; every change runs through an explicit action, is
 * confirmed when destructive, and reports recoverable errors as a message instead of throwing.
 */

import { matchesKey } from "@earendil-works/pi-tui";
import { errorMessage } from "./errors.ts";
import type {
  ActionResult,
  CleanupMode,
  CleanupScope,
  ManagerActions,
  ManagerComponent,
  ManagerData,
  ManagerTheme,
  ManagerViewState,
  Pane,
  PendingIntegrationRow,
  SessionRow,
  WorkspaceRow,
} from "./types.ts";
import {
  candidateLabel,
  DEFAULT_VIEWPORT,
  frameLines,
  frameTitle,
  isClosedWorkspace,
  type ManagerEntry,
  renderManager,
  scrollOffset,
  selectedEntry,
  sessionWindow,
  targetWorkspaceId,
  visibleEntries,
  workspaceInCurrentProject,
  workspaceLabel,
  workspaceSessionBusy,
  workspaceWindow,
} from "./view.ts";

export interface ManagerComponentOptions {
  data: ManagerData;
  actions: ManagerActions;
  theme: ManagerTheme;
  done: (value?: unknown) => void;
  requestRender: () => void;
  /** Terminal key decoding; defaults to the real Pi TUI decoder. */
  match?: (data: string, keybinding: string) => boolean;
  now?: () => number;
  viewport?: number;
  initial?: Partial<ManagerViewState>;
  /** How long a notice stays on screen; tests set it explicitly. */
  noticeTimeoutMs?: number;
  /** Live-refresh cadence while the panel is open; defaults to 2000ms, 0 disables it. */
  refreshIntervalMs?: number;
}

/** A notice is a glance: long enough to read once, short enough never to become furniture. */
const NOTICE_TIMEOUT_MS = 5000;

/** How often an open panel re-reads its data, so new worktrees and session titles appear live. */
const DEFAULT_REFRESH_INTERVAL_MS = 2000;

type PromptState = { kind: "search"; label: string; value: string };

interface ConfirmState {
  message: string;
  run: () => Promise<ActionResult>;
}

interface ChoiceState {
  title: string;
  options: readonly string[];
  index: number;
}

interface NoticeState {
  ok: boolean;
  message: string;
}

const SCOPE_OPTIONS = ["Current project", "All registered projects"] as const;
const MODE_OPTIONS = [
  "Clean worktrees only (nothing uncommitted)",
  "Force: also discard uncommitted changes",
] as const;

export function createManagerComponent(options: ManagerComponentOptions): ManagerComponent {
  const match =
    options.match ??
    ((data: string, keybinding: string) =>
      matchesKey(data, keybinding as Parameters<typeof matchesKey>[1]));
  const now = options.now ?? (() => Date.now());
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const theme = options.theme;
  const actions = options.actions;

  let data = options.data;
  const view: ManagerViewState = {
    pane: "workspaces",
    workspaceIndex: 0,
    sessionIndex: 0,
    allProjects: false,
    tagFilter: "in progress",
    search: "",
    ...options.initial,
  };
  // Open on the workspace this session is in, even when the project's checkout leads the rail.
  const startIndex = visibleEntries(data, view, now()).entries.findIndex(
    (entry) => entry.kind === "managed" && entry.workspace.isCurrent,
  );
  if (options.initial?.workspaceIndex === undefined && startIndex > 0) {
    view.workspaceIndex = startIndex;
  }
  const offsets = { workspaces: 0, sessions: 0 };
  let prompt: PromptState | null = null;
  let choice: ChoiceState | null = null;
  let confirm: ConfirmState | null = null;
  let notice: NoticeState | null = null;
  let cleanupScope: CleanupScope | null = null;
  // Bumped whenever a dialog is cancelled, so an in-flight preview cannot reopen it.
  let dialogEpoch = 0;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let refreshing = false;
  let disposed = false;
  let busy = false;
  let pending: Promise<void> = Promise.resolve();
  let cache: { width: number; revision: number; lines: string[] } | null = null;
  let revision = 0;

  const entries = (): ReturnType<typeof visibleEntries> => visibleEntries(data, view, now());

  const focusedEntry = (): ManagerEntry | null => selectedEntry(entries(), view.workspaceIndex);

  const focusedWorkspace = () => {
    const entry = focusedEntry();
    if (entry === null || entry.kind === "project") return null;
    return entry.workspace;
  };

  const sessions = (): readonly SessionRow[] => focusedWorkspace()?.sessions ?? [];

  const candidates = (): readonly PendingIntegrationRow[] => {
    const workspace = focusedWorkspace();
    if (workspace === null) return [];
    return data.integrations.filter((integration) =>
      integration.parentWorkspaceId !== undefined
        ? integration.parentWorkspaceId === targetWorkspaceId(workspace)
        : integration.workspaceName === workspace.displayName,
    );
  };

  const selectedSession = (): SessionRow | null => sessions()[view.sessionIndex] ?? null;

  const candidatesActive = (): boolean =>
    candidates().length > 0 && ((view.candidateIndex ?? null) !== null || sessions().length === 0);

  const selectedCandidate = (): PendingIntegrationRow | null => {
    if (!candidatesActive()) return null;
    return candidates()[view.candidateIndex ?? 0] ?? null;
  };

  function changed(): void {
    revision += 1;
    cache = null;
    options.requestRender();
  }

  function stopRefresh(): void {
    if (refreshTimer !== null) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  /** Close the panel: no live refresh (or any other timer) survives it. */
  function finish(): void {
    disposed = true;
    stopRefresh();
    options.done();
  }

  /**
   * A notice is a glance, not a permanent fixture: it clears itself after a few seconds so a stale
   * refusal never sits under a panel that already moved on. The timer is replaced by the next
   * notice and cleared with the panel.
   */
  function setNotice(next: NoticeState | null): void {
    notice = next;
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (next !== null) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        notice = null;
        changed();
      }, options.noticeTimeoutMs ?? NOTICE_TIMEOUT_MS);
      (noticeTimer as { unref?: () => void }).unref?.();
    }
    changed();
  }

  function say(ok: boolean, message: string): void {
    setNotice({ ok, message });
  }

  function sessionCollisionMessage(workspace: WorkspaceRow): string {
    return `pi-workspaces: another session is already working in workspace ${workspaceLabel(workspace)}; opening another conversation there is blocked to avoid collisions. Close that session first.`;
  }

  function clampSelection(): void {
    const list = entries();
    if (list.entries.length === 0) {
      view.workspaceIndex = 0;
    } else if (view.workspaceIndex >= list.entries.length) {
      view.workspaceIndex = list.entries.length - 1;
    }
    const sessionCount = sessions().length;
    if (sessionCount === 0) {
      view.sessionIndex = 0;
    } else if (view.sessionIndex >= sessionCount) {
      view.sessionIndex = sessionCount - 1;
    }
    const candidateCount = candidates().length;
    if ((view.candidateIndex ?? null) !== null) {
      if (candidateCount === 0) view.candidateIndex = null;
      else if ((view.candidateIndex ?? 0) >= candidateCount)
        view.candidateIndex = candidateCount - 1;
    }
  }

  function revealWorkspace(): void {
    const list = entries();
    const line = list.lines.findIndex((entry) => entry.index === view.workspaceIndex);
    offsets.workspaces = scrollOffset(
      offsets.workspaces,
      Math.max(0, line),
      workspaceWindow(viewport),
      list.lines.length,
    );
  }

  function revealSession(): void {
    // The rendered window reserves up to two rows for its scroll hints, so the offset
    // keeps the selection inside the data rows that remain visible.
    const visible = Math.max(1, sessionWindow(viewport, focusedWorkspace()) - 2);
    offsets.sessions = scrollOffset(
      offsets.sessions,
      view.sessionIndex,
      visible,
      sessions().length,
    );
  }

  /** Track one action: visible while in flight, then reported and followed by a reload. */
  function track(work: () => Promise<void>): Promise<void> {
    busy = true;
    changed();
    const next = pending.then(async () => {
      try {
        await work();
      } catch (error) {
        setNotice({ ok: false, message: `pi-workspaces: ${errorMessage(error)}` });
      } finally {
        busy = false;
        changed();
      }
    });
    pending = next.catch(() => undefined);
    return next;
  }

  function runAction(
    action: () => Promise<ActionResult>,
    options: { reload?: boolean; reloadAlways?: boolean } = {},
  ): Promise<void> {
    return track(async () => {
      let result: ActionResult;
      try {
        result = await action();
      } catch (error) {
        result = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      setNotice({ ok: result.ok, message: result.message });
      const shouldReload = options.reloadAlways === true || (result.ok && options.reload !== false);
      if (shouldReload) await reload();
    });
  }

  async function reload(): Promise<void> {
    data = await actions.reload(view.allProjects);
    clampSelection();
    changed();
  }

  function matchKey(data: string, keybinding: string): boolean {
    return match(data, keybinding);
  }

  /** Match one letter from the PRD table in either case. */
  function pressedLetter(input: string, letter: string): boolean {
    const lower = letter.toLowerCase();
    return match(input, lower) || match(input, `shift+${lower}`);
  }

  /**
   * Switch between the session's project and every project. Opening the panel reads one project;
   * the rest are fetched the first time this view asks for them, with a loading line on screen.
   */
  let loadedAllProjects = false;
  let loadingAllProjects = false;

  function toggleAllProjects(): void {
    view.allProjects = !view.allProjects;
    view.expandedProjects = [];
    view.workspaceIndex = 0;
    view.sessionIndex = 0;
    view.candidateIndex = null;
    offsets.workspaces = 0;
    offsets.sessions = 0;
    if (!view.allProjects || loadedAllProjects) {
      changed();
      return;
    }
    loadingAllProjects = true;
    changed();
    void track(async () => {
      try {
        data = await actions.reload(true);
        loadedAllProjects = true;
      } catch (error) {
        setNotice({ ok: false, message: `pi-workspaces: ${errorMessage(error)}` });
      }
      loadingAllProjects = false;
      clampSelection();
      changed();
    });
  }

  const TAG_FILTERS = ["in progress", "finished", "unfinished", "all"] as const;

  function cycleTagFilter(): void {
    const current = view.tagFilter ?? "in progress";
    const index = TAG_FILTERS.indexOf(current);
    view.tagFilter = TAG_FILTERS[(index + 1) % TAG_FILTERS.length] ?? "in progress";
    clampSelection();
    revealWorkspace();
    changed();
  }

  function isClosed(workspace: WorkspaceRow): boolean {
    return isClosedWorkspace(workspace);
  }

  function focusPane(pane: Pane): void {
    view.pane = pane;
    view.candidateIndex = null;
    changed();
  }

  function move(delta: number): void {
    if (prompt !== null) return;
    if (choice !== null) {
      const count = choice.options.length;
      choice = { ...choice, index: (choice.index + delta + count) % count };
      changed();
      return;
    }
    if (view.pane === "workspaces") {
      const count = entries().entries.length;
      if (count === 0) return;
      view.workspaceIndex = Math.min(Math.max(view.workspaceIndex + delta, 0), count - 1);
      view.sessionIndex = 0;
      view.candidateIndex = null;
      offsets.sessions = 0;
      revealWorkspace();
    } else if (candidatesActive()) {
      const count = candidates().length;
      if (count === 0) return;
      const current = view.candidateIndex ?? 0;
      view.candidateIndex = Math.min(Math.max(current + delta, 0), count - 1);
    } else {
      const count = sessions().length;
      if (count === 0) return;
      view.sessionIndex = Math.min(Math.max(view.sessionIndex + delta, 0), count - 1);
      revealSession();
    }
    changed();
  }

  function openPrompt(next: PromptState): void {
    prompt = next;
    confirm = null;
    choice = null;
    changed();
  }

  function submitPrompt(): void {
    const current = prompt;
    if (current === null) return;
    prompt = null;
    switch (current.kind) {
      case "search": {
        view.search = current.value;
        changed();
        return;
      }
    }
  }

  function promptKey(input: string): void {
    const current = prompt;
    if (current === null) return;
    if (matchKey(input, "escape")) {
      prompt = null;
      if (current.kind === "search") {
        view.search = "";
      } else {
      }
      changed();
      return;
    }
    if (matchKey(input, "enter") || matchKey(input, "return")) {
      submitPrompt();
      return;
    }
    if (matchKey(input, "backspace")) {
      prompt = { ...current, value: current.value.slice(0, -1) };
      if (prompt.kind === "search") view.search = prompt.value;
      changed();
      return;
    }
    if (isPrintable(input)) {
      prompt = { ...current, value: current.value + input };
      if (prompt.kind === "search") view.search = prompt.value;
      changed();
    }
  }

  function isPrintable(input: string): boolean {
    if (input.length !== 1) return false;
    const code = input.codePointAt(0) ?? 0;
    return code >= 0x20 && code !== 0x7f;
  }

  function cancelOverlay(): boolean {
    dialogEpoch += 1;
    if (prompt !== null) {
      prompt = null;
      return true;
    }
    if (choice !== null) {
      choice = null;
      return true;
    }
    if (confirm !== null) {
      confirm = null;
      return true;
    }
    return false;
  }

  function startConfirm(message: string, run: () => Promise<ActionResult>): void {
    confirm = { message, run };
    changed();
  }

  function toggleProject(entry: Extract<ManagerEntry, { kind: "project" }>): void {
    const open = view.expandedProjects ?? [];
    view.expandedProjects = entry.expanded
      ? open.filter((id) => id !== entry.project.id)
      : [...open, entry.project.id];
    clampSelection();
    changed();
  }

  function openAction(entry: ManagerEntry): void {
    if (entry.kind === "project") {
      toggleProject(entry);
      return;
    }
    if (entry.kind !== "managed") {
      say(false, "only a managed workspace can be opened; nothing was modified.");
      return;
    }
    const workspace = entry.workspace;
    if (isClosedWorkspace(workspace)) {
      const restore = actions.restoreWorkspace;
      if (restore === undefined) {
        say(
          false,
          "restoring a closed workspace is unavailable in this host; nothing was changed.",
        );
        return;
      }
      startConfirm(`Restore workspace ${workspaceLabel(workspace)}?`, () =>
        restore(targetWorkspaceId(workspace)),
      );
      return;
    }
    // /files reviews only the current project: rows of another project show no enter hint and
    // Enter is a silent no-op, never a /files argument error.
    if (!workspaceInCurrentProject(workspace, data.repositoryId)) return;
    openFilesAction(workspace);
  }

  /**
   * Remove one worktree, ours or foreign, with the same one-line warning a cleanup shows, but about
   * that worktree alone. The checkout and the bound workspace are never candidates.
   */
  function deleteWorktreeAction(entry: ManagerEntry | null): void {
    if (entry === null || entry.kind !== "managed") return;
    const workspace = entry.workspace;
    if (workspace.isPrimaryCheckout === true) {
      say(false, "the primary checkout is not a worktree; nothing to close.");
      return;
    }
    if (isClosedWorkspace(workspace)) {
      say(false, "that worktree is already closed; press Enter on its row to restore it.");
      return;
    }
    if (workspace.isCurrent === true || workspace.open === true || workspace.lease !== null) {
      say(
        false,
        `pi-workspaces: cannot close workspace ${workspaceLabel(workspace)}: a session is working there; close that session first.`,
      );
      return;
    }
    const target = workspace.unmanaged === true ? workspace.id : targetWorkspaceId(workspace);
    const epoch = ++dialogEpoch;
    void track(async () => {
      let preview: ActionResult & { token?: unknown };
      try {
        preview = await actions.previewWorktreeRemoval(target);
      } catch (error) {
        preview = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      if (epoch !== dialogEpoch) return;
      if (!preview.ok) {
        setNotice({ ok: false, message: preview.message });
        return;
      }
      const token = preview.token;
      confirm = {
        message: preview.message,
        run: () => actions.deleteWorktree(target, token),
      };
      changed();
    });
  }

  function cleanupAction(): void {
    choice = { title: "Cleanup scope", options: SCOPE_OPTIONS, index: 0 };
    changed();
  }

  /** Scope then mode, then the preview says what it would remove before anything runs. */
  function askCleanupMode(scope: CleanupScope): void {
    choice = { title: "Cleanup mode", options: MODE_OPTIONS, index: 0 };
    cleanupScope = scope;
    changed();
  }

  function runCleanupPreview(scope: CleanupScope, mode: CleanupMode): void {
    const epoch = ++dialogEpoch;
    void track(async () => {
      let preview: ActionResult & { token?: unknown };
      try {
        preview = await actions.previewCleanup(scope, mode);
      } catch (error) {
        preview = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      // The user cancelled while the preview was measuring: nothing opens and nothing runs.
      if (epoch !== dialogEpoch) return;
      if (!preview.ok) {
        setNotice({ ok: false, message: preview.message });
        return;
      }
      if (/nothing to (?:remove|clean)/i.test(preview.message)) {
        setNotice({ ok: true, message: preview.message });
        return;
      }
      const token = preview.token;
      confirm = {
        message: preview.message,
        run: () => actions.executeCleanup(scope, token, mode),
      };
      changed();
    });
  }

  function submitChoice(): void {
    const current = choice;
    if (current === null) return;
    choice = null;
    if (current.title === "Cleanup mode") {
      const mode: CleanupMode = current.index === 0 ? "clean" : "force";
      runCleanupPreview(cleanupScope ?? "project", mode);
      return;
    }
    const scope: CleanupScope = current.index === 0 ? "project" : "global";
    askCleanupMode(scope);
  }

  function openOddAction(workspace: ManagerEntry & { kind: "managed" }): void {
    const { workspace: row } = workspace;
    // The focused row's own ODD document, never another ODD of the same worktree.
    const oddPath = row.oddPath ?? row.odds[0]?.path;
    if (oddPath === undefined || oddPath === null) {
      say(false, "this workspace has no associated ODD; nothing to open.");
      return;
    }
    const open = actions.openOdd;
    if (open === undefined) {
      say(false, "opening the ODD panel is unavailable in this host; nothing was changed.");
      return;
    }
    void track(async () => {
      let result: ActionResult;
      try {
        result = await open(oddPath, row);
      } catch (error) {
        result = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      setNotice({ ok: result.ok, message: result.message });
      changed();
      if (result.ok) finish();
    });
  }

  function workspacesKey(input: string): void {
    const entry = focusedEntry();
    if (pressedLetter(input, "F")) {
      cycleTagFilter();
      return;
    }
    if (pressedLetter(input, "A")) {
      toggleAllProjects();
      return;
    }
    if (pressedLetter(input, "o")) {
      if (entry !== null && entry.kind === "managed") {
        openOddAction(entry);
      } else {
        say(false, "this row has no associated ODD; nothing to open.");
      }
      return;
    }
    if (pressedLetter(input, "X")) {
      deleteWorktreeAction(entry);
      return;
    }
    if (pressedLetter(input, "C")) {
      cleanupAction();
      return;
    }
    if (input === "/") {
      openPrompt({
        kind: "search",
        label: "Search workspaces and ODD titles (Esc clears)",
        value: view.search ?? "",
      });
      return;
    }
    if (matchKey(input, "enter") || matchKey(input, "return")) {
      if (entry === null) {
        return;
      }
      openAction(entry);
    }
  }

  /**
   * A switch is prepared inside the panel and performed by the command once it closes: session
   * replacement tears down the runtime this overlay is drawn on. The panel closes itself right after
   * the request is recorded, so the conversation the user picked is the one that starts.
   */
  function startSwitch(action: () => Promise<ActionResult>): void {
    void track(async () => {
      let result: ActionResult;
      try {
        result = await action();
      } catch (error) {
        result = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      setNotice({ ok: result.ok, message: result.message });
      changed();
      if (result.ok) finish();
    });
  }

  function openFilesAction(workspace: WorkspaceRow): void {
    const open = actions.openWorkspaceFiles;
    if (open === undefined) {
      say(false, "opening a worktree in /files is unavailable in this host; nothing was changed.");
      return;
    }
    void track(async () => {
      let result: ActionResult;
      try {
        result = await open(workspace);
      } catch (error) {
        result = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      setNotice({ ok: result.ok, message: result.message });
      changed();
      if (result.ok) finish();
    });
  }

  function inspectCandidateAction(integration: PendingIntegrationRow): void {
    const inspect = actions.inspectCandidate;
    if (inspect === undefined) {
      say(false, "opening a candidate in /files is unavailable in this host; nothing was changed.");
      return;
    }
    void track(async () => {
      let result: ActionResult;
      try {
        result = await inspect(integration.id, integration.childPath);
      } catch (error) {
        result = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      setNotice({ ok: result.ok, message: result.message });
      changed();
      if (result.ok) finish();
    });
  }

  function confirmCandidate(
    integration: PendingIntegrationRow,
    action: "integrate" | "discard",
  ): void {
    const decide =
      action === "integrate" ? actions.integrateIntegration : actions.discardIntegration;
    const name = candidateLabel(integration);
    const message =
      action === "integrate"
        ? `Integrate ${name}? Nothing is committed.`
        : `Discard ${name}? Its changes are lost.`;
    startConfirm(message, () => decide(integration.id));
  }

  function sessionsKey(input: string): void {
    if (matchKey(input, "enter") || matchKey(input, "return")) {
      const candidate = selectedCandidate();
      if (candidate !== null) {
        inspectCandidateAction(candidate);
        return;
      }
      const session = selectedSession();
      if (session === null) {
        return;
      }
      const workspace = focusedWorkspace();
      if (workspace !== null && isClosed(workspace)) {
        say(
          false,
          `workspace ${workspaceLabel(workspace)} is closed; restore it from its workspace row before resuming this conversation.`,
        );
        return;
      }
      // No Enter resume hint means the action is disabled: Enter is a silent no-op, never a
      // rejection message, when another live session is already active in this worktree.
      if (workspace !== null && workspaceSessionBusy(workspace)) {
        return;
      }
      if (session.isCurrent) {
        say(false, "this is the conversation you are in; nothing to resume.");
        return;
      }
      if (session.open === true) {
        say(
          false,
          "another Pi has that conversation open; finish it there before resuming it here.",
        );
        return;
      }
      startSwitch(() => actions.resumeSession(session.id));
      return;
    }
    if (pressedLetter(input, "I")) {
      const candidate = selectedCandidate();
      if (candidate !== null) {
        confirmCandidate(candidate, "integrate");
      }
      return;
    }
    if (pressedLetter(input, "X")) {
      const candidate = selectedCandidate();
      if (candidate !== null) {
        confirmCandidate(candidate, "discard");
        return;
      }
      const session = selectedSession();
      if (session === null) {
        return;
      }
      if (session.isCurrent) {
        say(false, "this is the conversation you are in; it cannot be deleted here.");
        return;
      }
      if (session.open === true) {
        say(false, "another Pi has that conversation open; close it there before deleting it.");
        return;
      }
      startConfirm(`Delete conversation ${session.name}? Cannot be undone.`, () =>
        actions.deleteSession(session.id),
      );
    }
  }

  function handleInput(input: string): void {
    if (busy) {
      // An action in flight does not trap the keyboard: Esc closes the dialog or the panel at once
      // instead of waiting for a preview that is measuring worktrees on disk.
      if (matchKey(input, "escape")) {
        if (confirm !== null || choice !== null) {
          dialogEpoch += 1;
          confirm = null;
          choice = null;
          changed();
          return;
        }
        finish();
      }
      return;
    }
    if (prompt !== null) {
      promptKey(input);
      return;
    }

    if (choice !== null) {
      if (matchKey(input, "escape")) {
        dialogEpoch += 1;
        choice = null;
        changed();
        return;
      }
      if (matchKey(input, "enter") || matchKey(input, "return")) {
        submitChoice();
        return;
      }
      if (matchKey(input, "up")) move(-1);
      if (matchKey(input, "down")) move(1);
      return;
    }

    if (confirm !== null) {
      if (matchKey(input, "escape") || pressedLetter(input, "N")) {
        cancelOverlay();
        changed();
        return;
      }
      if (pressedLetter(input, "Y") || matchKey(input, "enter") || matchKey(input, "return")) {
        const pendingConfirm = confirm;
        confirm = null;
        void runAction(pendingConfirm.run, { reloadAlways: true });
      }
      return;
    }

    if (matchKey(input, "escape")) {
      if ((view.search ?? "") !== "" && view.pane === "workspaces") {
        view.search = "";
        view.workspaceIndex = 0;
        clampSelection();
        changed();
        return;
      }
      finish();
      return;
    }
    if (matchKey(input, "tab")) {
      if (view.pane === "workspaces") {
        focusPane("sessions");
        return;
      }
      if (sessions().length > 0 && candidates().length > 0) {
        view.candidateIndex = (view.candidateIndex ?? null) === null ? 0 : null;
        changed();
        return;
      }
      focusPane("workspaces");
      return;
    }
    // The left/right arrows move one step along the focus path: workspaces → sessions → candidates,
    // and back. They follow the same two tabs Tab switches when a workspace has candidates, so the
    // legend names only ⇆ without listing the hidden accelerators.
    if (matchKey(input, "right")) {
      // The right pane is only reachable when a managed workspace is focused: an empty list
      // or a project header has no conversations to show.
      if (view.pane === "workspaces") {
        if (focusedEntry()?.kind === "managed") focusPane("sessions");
        return;
      }
      if (
        sessions().length > 0 &&
        candidates().length > 0 &&
        (view.candidateIndex ?? null) === null
      ) {
        view.candidateIndex = 0;
        changed();
      }
      return;
    }
    if (matchKey(input, "left")) {
      if (view.pane === "workspaces") return;
      if (
        sessions().length > 0 &&
        candidates().length > 0 &&
        (view.candidateIndex ?? null) !== null
      ) {
        view.candidateIndex = null;
        changed();
        return;
      }
      focusPane("workspaces");
      return;
    }
    if (matchKey(input, "up")) {
      move(-1);
      return;
    }
    if (matchKey(input, "down")) {
      move(1);
      return;
    }

    if (view.pane === "workspaces") workspacesKey(input);
    else sessionsKey(input);
  }

  /**
   * One live refresh of an open panel. Skipped while an action is busy, another refresh is in
   * flight, or the all-projects load is running, so ticks never overlap or fight that loading
   * state; a failed reload keeps the last good data silently and the next tick retries.
   */
  async function refreshOnce(): Promise<void> {
    if (disposed || refreshing || busy || loadingAllProjects) return;
    refreshing = true;
    try {
      const next = await actions.reload(view.allProjects);
      if (disposed) return;
      data = next;
      if (view.allProjects) loadedAllProjects = true;
      clampSelection();
      changed();
    } catch {
      // Keep the last good data; the interval retrying on the next tick is the only recovery.
    } finally {
      refreshing = false;
    }
  }

  const refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  if (refreshIntervalMs > 0) {
    refreshTimer = setInterval(() => {
      void refreshOnce();
    }, refreshIntervalMs);
    (refreshTimer as { unref?: () => void }).unref?.();
  }

  return {
    render(width: number): string[] {
      if (cache !== null && cache.width === width && cache.revision === revision) {
        return cache.lines;
      }
      const inner = Math.max(1, width - 4);
      const content = renderManager({
        data,
        view,
        offsets,
        width: inner,
        theme,
        viewport,
        now: now(),
        prompt: prompt === null ? null : { label: prompt.label, value: prompt.value },
        choice,
        confirm: confirm === null ? null : { message: confirm.message },
        notice,
        busy,
        loading: loadingAllProjects,
      });
      const lines = width < 8 ? content : frameLines(content, width, frameTitle(), theme);
      cache = { width, revision, lines };
      return lines;
    },
    handleInput,
    invalidate(): void {
      cache = null;
    },
    dispose(): void {
      disposed = true;
      stopRefresh();
      if (noticeTimer !== null) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
      }
    },
    state(): ManagerViewState {
      return { ...view };
    },
    settled(): Promise<void> {
      return pending;
    },
  };
}

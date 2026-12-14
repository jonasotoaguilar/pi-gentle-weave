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
  CleanupScope,
  ManagerActions,
  ManagerComponent,
  ManagerData,
  ManagerTheme,
  ManagerViewState,
  Pane,
  SessionRow,
} from "./types.ts";
import {
  DEFAULT_VIEWPORT,
  frameLines,
  frameTitle,
  type ManagerEntry,
  renderManager,
  scrollOffset,
  selectedEntry,
  sessionWindow,
  visibleEntries,
  workspaceLabel,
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
}

/** A notice is a glance: long enough to read once, short enough never to become furniture. */
const NOTICE_TIMEOUT_MS = 5000;

type PromptState =
  | { kind: "new-name"; label: string; value: string }
  | { kind: "search"; label: string; value: string }
  | { kind: "rename"; label: string; value: string; workspaceId: string }
  | { kind: "rename-session"; label: string; value: string; sessionId: string };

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
    showInactive: false,
    pane: "workspaces",
    workspaceIndex: 0,
    sessionIndex: 0,
    allProjects: false,
    search: "",
    ...options.initial,
  };
  const offsets = { workspaces: 0, sessions: 0 };
  let prompt: PromptState | null = null;
  let choice: ChoiceState | null = null;
  let confirm: ConfirmState | null = null;
  let notice: NoticeState | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  let pending: Promise<void> = Promise.resolve();
  let cache: { width: number; revision: number; lines: string[] } | null = null;
  let revision = 0;

  const entries = (): ReturnType<typeof visibleEntries> => visibleEntries(data, view, now());

  const focusedEntry = (): ManagerEntry | null => selectedEntry(entries(), view.workspaceIndex);

  const focusedWorkspace = () => {
    const entry = focusedEntry();
    if (entry === null || entry.kind === "integration") return null;
    return entry.workspace;
  };

  const sessions = (): readonly SessionRow[] => focusedWorkspace()?.sessions ?? [];

  const selectedSession = (): SessionRow | null => sessions()[view.sessionIndex] ?? null;

  function changed(): void {
    revision += 1;
    cache = null;
    options.requestRender();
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
    offsets.sessions = scrollOffset(
      offsets.sessions,
      view.sessionIndex,
      sessionWindow(viewport),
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
    data = await actions.reload();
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

  /** Swap the live workspaces for the paused, archived and missing ones, or back. */
  function toggleHidden(): void {
    view.showInactive = !view.showInactive;
    view.workspaceIndex = 0;
    view.sessionIndex = 0;
    offsets.workspaces = 0;
    offsets.sessions = 0;
    changed();
  }

  /** Switch between the session's project and every project; the list stays where it is. */
  function toggleAllProjects(): void {
    view.allProjects = !view.allProjects;
    view.workspaceIndex = 0;
    view.sessionIndex = 0;
    offsets.workspaces = 0;
    offsets.sessions = 0;
    changed();
  }

  function focusPane(pane: Pane): void {
    view.pane = pane;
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
      offsets.sessions = 0;
      revealWorkspace();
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
      case "new-name": {
        const name = current.value.trim() === "" ? null : current.value.trim();
        startSwitch(() => actions.createWorkspace({ name, base: null }));
        return;
      }
      case "rename": {
        const displayName = current.value.trim();
        if (displayName === "") {
          changed();
          return;
        }
        void runAction(() => actions.rename(current.workspaceId, displayName));
        return;
      }
      case "rename-session": {
        const displayName = current.value.trim();
        if (displayName === "") {
          changed();
          return;
        }
        void runAction(() => actions.renameSession(current.sessionId, displayName), {
          reload: false,
        });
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
        setNotice({ ok: false, message: "cancelled; nothing was modified." });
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
    if (prompt !== null) {
      prompt = null;
      say(false, "cancelled; nothing was modified.");
      return true;
    }
    if (choice !== null) {
      choice = null;
      say(false, "cancelled; nothing was modified.");
      return true;
    }
    if (confirm !== null) {
      confirm = null;
      say(false, "cancelled; nothing was modified.");
      return true;
    }
    return false;
  }

  function startConfirm(message: string, run: () => Promise<ActionResult>): void {
    confirm = { message, run };
    changed();
  }

  function destroyAction(entry: ManagerEntry): void {
    if (entry.kind === "integration") {
      say(false, "a pending integration is decided with I or X; nothing was modified.");
      return;
    }
    if (entry.kind === "recovery") {
      say(
        false,
        "recovery item: press Enter to restore an archived workspace or see why it cannot be restored.",
      );
      return;
    }
    const workspace = entry.workspace;
    const suspending = workspace.status !== "suspended";
    startConfirm(
      `${suspending ? "Suspend" : "Activate"} workspace ${workspace.displayName}? ${
        suspending
          ? "Files, sessions, identity and branch are preserved; active jobs and leases block suspension."
          : "The workspace returns to its previous lifecycle state."
      }`,
      () => actions.suspendOrResume(workspace.id),
    );
  }

  function archiveAction(entry: ManagerEntry): void {
    if (entry.kind !== "managed") {
      say(false, "only managed root workspaces can be archived; nothing was modified.");
      return;
    }
    const workspace = entry.workspace;
    startConfirm(
      `Archive workspace ${workspace.displayName}? Sessions, branch, files and ODD progress are preserved; removal is guarded separately.`,
      () => actions.archive(workspace.id),
    );
  }

  function renameAction(entry: ManagerEntry): void {
    if (entry.kind !== "managed") {
      say(false, "only managed root workspaces can be renamed; nothing was modified.");
      return;
    }
    openPrompt({
      kind: "rename",
      label: `Rename workspace ${entry.workspace.displayName} (empty cancels)`,
      value: "",
      workspaceId: entry.workspace.id,
    });
  }

  /**
   * Restore an archived workspace. A directory that no longer exists is recreated from the
   * recorded branch and revision, so that case is confirmed first; a refusal is shown as a
   * message and never thrown.
   */
  function restoreAction(entry: ManagerEntry): void {
    if (entry.kind !== "recovery") {
      say(false, "no archived workspace is selected; nothing was modified.");
      return;
    }
    const workspace = entry.workspace;
    if (workspace.status !== "archived" || workspace.directoryExists) {
      void runAction(() => actions.restoreWorkspace(workspace.id));
      return;
    }
    startConfirm(
      `Restore workspace ${workspace.displayName}? Its directory is recreated at ${workspace.path} from the recorded branch ${
        workspace.branch ?? "detached"
      } and revision; nothing is deleted and its sessions, ODD metadata and associations stay.`,
      () => actions.restoreWorkspace(workspace.id),
    );
  }

  function openAction(entry: ManagerEntry): void {
    if (entry.kind !== "managed") {
      say(false, "only a managed workspace can be opened; nothing was modified.");
      return;
    }
    const workspace = entry.workspace;
    if (workspace.isPrimaryCheckout === true) {
      // The checkout is not a workspace: opening it means reading its conversations, nothing else.
      view.pane = "sessions";
      changed();
      return;
    }
    if (workspace.takeoverIdle === true) {
      const takeover = actions.takeoverLease;
      startConfirm(
        `Take over ${workspaceLabel(workspace)}? Session ${workspace.leaseOwnerSessionId ?? "another session"} holds its writer lease and reports idle.`,
        () =>
          takeover === undefined
            ? Promise.resolve({
                ok: false,
                message: "pi-workspaces: lease takeover is unavailable in this host.",
              })
            : takeover(workspace.id),
      );
      return;
    }
    // One column, one verb: the rail opens the detail, it never picks a conversation for you.
    focusPane("sessions");
  }

  function cleanupAction(): void {
    choice = { title: "Cleanup scope", options: SCOPE_OPTIONS, index: 0 };
    changed();
  }

  function submitChoice(): void {
    const current = choice;
    if (current === null) return;
    choice = null;
    const scope: CleanupScope = current.index === 0 ? "project" : "global";
    const scopeLabel = current.index === 0 ? "the current project" : "all registered projects";
    void track(async () => {
      let preview: ActionResult & { token?: unknown };
      try {
        preview = await actions.previewCleanup(scope);
      } catch (error) {
        preview = { ok: false, message: `pi-workspaces: ${errorMessage(error)}` };
      }
      if (!preview.ok) {
        setNotice({ ok: false, message: preview.message });
        return;
      }
      const token = preview.token;
      confirm = {
        message: `${preview.message}. Clean up delegated worktrees in ${scopeLabel}? Sessions, branches and unpublished work are preserved.`,
        run: () => actions.executeCleanup(scope, token),
      };
      changed();
    });
  }

  function workspacesKey(input: string): void {
    const entry = focusedEntry();
    if (entry !== null && entry.kind === "integration") {
      integrationKey(entry.integration, input);
      return;
    }
    if (pressedLetter(input, "N")) {
      openPrompt({
        kind: "new-name",
        label: "New workspace name",
        value: "",
      });
      return;
    }
    if (pressedLetter(input, "A")) {
      toggleAllProjects();
      return;
    }
    if (pressedLetter(input, "H")) {
      toggleHidden();
      return;
    }
    if (pressedLetter(input, "S")) {
      if (entry === null) {
        say(false, "no workspace is selected; nothing was modified.");
        return;
      }
      if (entry.kind === "managed" && entry.workspace.isPrimaryCheckout === true) {
        say(false, "the primary checkout is not a managed worktree; nothing was modified.");
        return;
      }
      destroyAction(entry);
      return;
    }
    if (pressedLetter(input, "R")) {
      if (entry === null) {
        say(false, "no workspace is selected; nothing was modified.");
        return;
      }
      if (entry.kind === "managed" && entry.workspace.isPrimaryCheckout === true) {
        say(false, "the primary checkout is not a managed worktree; nothing was modified.");
        return;
      }
      renameAction(entry);
      return;
    }
    if (pressedLetter(input, "D")) {
      if (entry === null) {
        say(false, "no workspace is selected; nothing was modified.");
        return;
      }
      if (entry.kind === "managed" && entry.workspace.isPrimaryCheckout === true) {
        say(false, "the primary checkout is not a managed worktree; nothing was modified.");
        return;
      }
      archiveAction(entry);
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
        say(false, "no workspace is selected; nothing was modified.");
        return;
      }
      if (entry.kind === "recovery") {
        restoreAction(entry);
        return;
      }
      openAction(entry);
    }
  }

  /**
   * A pending integration is decided, never mutated by selection: `I` integrates it into the parent
   * worktree without committing, `X` discards it. Both ask first and both remove the child worktree
   * once the retained change is settled. Filter, externals and cleanup stay reachable from the row.
   */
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
      if (result.ok) options.done();
    });
  }

  function integrationKey(integration: { id: string; workspaceName: string }, input: string): void {
    if (pressedLetter(input, "A")) {
      toggleAllProjects();
      return;
    }
    if (pressedLetter(input, "H")) {
      toggleHidden();
      return;
    }
    if (pressedLetter(input, "C")) {
      cleanupAction();
      return;
    }
    if (pressedLetter(input, "I") || pressedLetter(input, "X")) {
      const action = pressedLetter(input, "I") ? "integrate" : "discard";
      void track(async () => {
        const inspection = await actions.inspectIntegration(integration.id);
        const verb =
          action === "integrate"
            ? "Integrate these changes into the parent worktree (nothing is committed)?"
            : "Discard these changes for good?";
        startConfirm(`${inspection.message} ${verb}`, () =>
          action === "integrate"
            ? actions.integrateIntegration(integration.id)
            : actions.discardIntegration(integration.id),
        );
      });
      return;
    }
    say(
      false,
      "this row is a pending integration: press I to integrate it or X to discard it; nothing was modified.",
    );
  }

  function sessionsKey(input: string): void {
    const workspace = focusedWorkspace();
    if (pressedLetter(input, "N")) {
      if (workspace === null) {
        say(false, "select a managed workspace before starting a conversation.");
        return;
      }
      startSwitch(() => actions.newConversation(workspace.id));
      return;
    }
    if (pressedLetter(input, "R")) {
      const session = selectedSession();
      if (session === null) {
        say(false, "no conversation is selected; nothing was modified.");
        return;
      }
      openPrompt({
        kind: "rename-session",
        label: `Rename conversation ${session.name} (empty cancels)`,
        value: "",
        sessionId: session.id,
      });
      return;
    }
    if (matchKey(input, "enter") || matchKey(input, "return")) {
      const session = selectedSession();
      if (session === null) {
        say(false, "no conversation is selected; nothing was modified.");
        return;
      }
      if (session.isCurrent) {
        say(false, "this is the conversation you are in; nothing to resume.");
        return;
      }
      startSwitch(() => actions.resumeSession(session.id));
      return;
    }
    if (pressedLetter(input, "X")) {
      const session = selectedSession();
      if (session === null) {
        say(false, "no conversation is selected; nothing was modified.");
        return;
      }
      if (session.isCurrent) {
        say(false, "this is the conversation you are in; it cannot be deleted here.");
        return;
      }
      startConfirm(
        `Delete conversation ${session.name}? Its file and its record are removed; this cannot be undone.`,
        () => actions.deleteSession(session.id),
      );
    }
  }

  function handleInput(input: string): void {
    if (busy) return;
    if (prompt !== null) {
      promptKey(input);
      return;
    }

    if (choice !== null) {
      if (matchKey(input, "escape")) {
        choice = null;
        say(false, "cancelled; nothing was modified.");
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
      options.done();
      return;
    }
    if (matchKey(input, "tab")) {
      focusPane(view.pane === "workspaces" ? "sessions" : "workspaces");
      return;
    }
    // The arrows follow the columns: right enters the conversations, left goes back. Tab does the
    // same and is the only one the legend names, so the hints stay short.
    if (matchKey(input, "right")) {
      if (view.pane !== "sessions") focusPane("sessions");
      return;
    }
    if (matchKey(input, "left")) {
      if (view.pane !== "workspaces") focusPane("workspaces");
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
      });
      const lines = width < 8 ? content : frameLines(content, width, frameTitle(), theme);
      cache = { width, revision, lines };
      return lines;
    },
    handleInput,
    invalidate(): void {
      cache = null;
    },
    state(): ManagerViewState {
      return { ...view };
    },
    settled(): Promise<void> {
      return pending;
    },
  };
}

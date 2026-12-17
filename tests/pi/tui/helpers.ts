import { matchesKey } from "@earendil-works/pi-tui";
import { tagState } from "../../../lib/odd/index.ts";
import type {
  ActionResult,
  ManagerActions,
  ManagerComponent,
  ManagerData,
  ManagerTheme,
  ManagerViewState,
  SessionRow,
  WorkspaceRow,
} from "../../../lib/tui/index.ts";
import { createManagerComponent } from "../../../lib/tui/index.ts";

/** Theme stand-in that keeps text readable in assertions (no ANSI sequences). */
export function plainTheme(): ManagerTheme {
  return {
    fg: (_token, text) => text,
    bold: (text) => text,
  };
}

/** Real terminal key decoding, exactly as the Pi TUI supplies it. */
export const realKeys = {
  matches: (data: string, keybinding: string): boolean =>
    matchesKey(data, keybinding as Parameters<typeof matchesKey>[1]),
};

export function sessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "session-1",
    name: "Fix the parser",
    lastActivityAt: 0,
    odd: { kind: "unknown", text: "unknown (no end-of-session snapshot recorded)" },
    isCurrent: false,
    ...overrides,
  };
}

export function workspaceRow(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: "ws-1",
    displayName: "workspace-1",
    status: "active",
    provenance: "manual",
    branch: "workspace/1",
    path: "/tmp/managed/workspace-1",
    directoryExists: true,
    dirty: null,
    lease: null,
    lastActivityAt: 0,
    sessionCount: 0,
    pendingMove: null,
    odds: [],
    sessions: [],
    isCurrent: false,
    closed: false,
    tags: tagState(false, false),
    ...overrides,
  };
}

export function managerData(overrides: Partial<ManagerData> = {}): ManagerData {
  return {
    repositoryId: "repo-1",
    currentWorkspaceId: null,
    sessionId: "session-current",
    loadedAt: 0,
    workspaces: [],
    integrations: [],
    unavailable: null,
    ...overrides,
  };
}

/**
 * Scripted actions. Every call is recorded so a test can prove that navigation,
 * filtering and toggling never mutated anything.
 */
export function fakeActions(
  options: {
    result?: ActionResult;
    results?: Record<string, ActionResult>;
    reloadData?: ManagerData;
  } = {},
): ManagerActions & { calls: string[] } {
  const calls: string[] = [];
  const pick = (name: string): ActionResult =>
    options.results?.[name] ??
    options.result ?? {
      ok: true,
      message: "done",
    };
  return {
    calls,
    async deleteSession(id) {
      calls.push(`deleteSession:${id}`);
      return pick("deleteSession");
    },
    async inspectCandidate(id, childPath) {
      calls.push(`inspectCandidate:${id}:${childPath}`);
      return pick("inspectCandidate");
    },
    async openWorkspaceFiles(workspace) {
      calls.push(`openWorkspaceFiles:${workspace.id}:${workspace.path}`);
      return pick("openWorkspaceFiles");
    },
    async inspectIntegration(id) {
      calls.push(`inspectIntegration:${id}`);
      return pick("inspectIntegration");
    },
    async integrateIntegration(id) {
      calls.push(`integrateIntegration:${id}`);
      return pick("integrateIntegration");
    },
    async discardIntegration(id) {
      calls.push(`discardIntegration:${id}`);
      return pick("discardIntegration");
    },
    async resumeSession(id) {
      calls.push(`resumeSession:${id}`);
      return pick("resumeSession");
    },
    async renameSession(id, name) {
      calls.push(`renameSession:${id}:${name}`);
      return pick("renameSession");
    },
    async previewCleanup(scope, mode) {
      calls.push(`previewCleanup:${scope}:${mode ?? "clean"}`);
      return { ...pick("previewCleanup"), token: { scope } };
    },
    async previewWorktreeRemoval(target) {
      calls.push(`previewWorktreeRemoval:${target}`);
      return { ...pick("previewWorktreeRemoval"), token: { preview: null, mode: "force" } };
    },
    async deleteWorktree(target, token) {
      calls.push(`deleteWorktree:${target}:${token === undefined ? "none" : "token"}`);
      return pick("deleteWorktree");
    },
    async restoreWorkspace(id) {
      calls.push(`restoreWorkspace:${id}`);
      return pick("restoreWorkspace");
    },
    async openOdd(oddPath) {
      calls.push(`openOdd:${oddPath}`);
      return pick("openOdd");
    },
    async executeCleanup(scope, token, mode) {
      calls.push(
        `executeCleanup:${scope}:${token === undefined ? "none" : "token"}:${mode ?? "clean"}`,
      );
      return pick("executeCleanup");
    },
    async reload(allProjects) {
      calls.push(allProjects === true ? "reload:all" : "reload");
      return options.reloadData ?? managerData();
    },
  };
}

export interface HarnessOptions {
  data?: ManagerData;
  actions?: ManagerActions & { calls: string[] };
  actionResults?: Record<string, ActionResult>;
  reloadData?: ManagerData;
  now?: number;
  viewport?: number;
  initial?: Partial<ManagerViewState>;
  theme?: ManagerTheme;
}

export interface Harness {
  readonly component: ManagerComponent;
  readonly calls: string[];
  render(width?: number): string;
  input(data: string): void;
  state(): ReturnType<ManagerComponent["state"]>;
  settle(): Promise<void>;
  closed(): boolean;
}

export function harness(options: HarnessOptions = {}): Harness {
  const actions =
    options.actions ??
    fakeActions({
      ...(options.actionResults === undefined ? {} : { results: options.actionResults }),
      // A reload without explicit data returns what the panel already shows, like the real one
      // does for a project re-read with nothing changed.
      reloadData: options.reloadData ?? options.data ?? managerData(),
    });
  let closed = false;
  const component = createManagerComponent({
    data: options.data ?? managerData(),
    actions,
    theme: options.theme ?? plainTheme(),
    match: realKeys.matches,
    now: () => options.now ?? 0,
    viewport: options.viewport ?? 6,
    ...(options.initial === undefined ? {} : { initial: options.initial }),
    requestRender: () => {},
    done: () => {
      closed = true;
    },
  });
  return {
    component,
    calls: actions.calls,
    render(width = 200) {
      return component.render(width).join("\n");
    },
    input(data: string) {
      component.handleInput(data);
    },
    state() {
      return component.state();
    },
    async settle() {
      await component.settled();
    },
    closed() {
      return closed;
    },
  };
}

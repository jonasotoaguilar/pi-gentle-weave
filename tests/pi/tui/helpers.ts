import { matchesKey } from "@earendil-works/pi-tui";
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
    externals: [],
    integrations: [],
    externalStatus: null,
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
    async createWorkspace(input) {
      calls.push(`createWorkspace:${input.name ?? ""}:${input.base ?? ""}`);
      return pick("createWorkspace");
    },
    async suspendOrResume(id) {
      calls.push(`suspendOrResume:${id}`);
      return pick("suspendOrResume");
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
    async rename(id, name) {
      calls.push(`rename:${id}:${name}`);
      return pick("rename");
    },
    async archive(id) {
      calls.push(`archive:${id}`);
      return pick("archive");
    },
    async restoreWorkspace(id) {
      calls.push(`restoreWorkspace:${id}`);
      return pick("restoreWorkspace");
    },
    async moveConversation(id) {
      calls.push(`moveConversation:${id}`);
      return pick("moveConversation");
    },
    async resumeSession(id) {
      calls.push(`resumeSession:${id}`);
      return pick("resumeSession");
    },
    async newConversation(id) {
      calls.push(`newConversation:${id}`);
      return pick("newConversation");
    },
    async renameSession(id, name) {
      calls.push(`renameSession:${id}:${name}`);
      return pick("renameSession");
    },
    async previewCleanup(scope) {
      calls.push(`previewCleanup:${scope}`);
      return { ...pick("previewCleanup"), token: { scope } };
    },
    async executeCleanup(scope, token) {
      calls.push(`executeCleanup:${scope}:${token === undefined ? "none" : "token"}`);
      return pick("executeCleanup");
    },
    async diagnostics() {
      calls.push("diagnostics");
      return pick("diagnostics");
    },
    async reload() {
      calls.push("reload");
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
      ...(options.reloadData === undefined ? {} : { reloadData: options.reloadData }),
    });
  let closed = false;
  const component = createManagerComponent({
    data: options.data ?? managerData(),
    actions,
    theme: plainTheme(),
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

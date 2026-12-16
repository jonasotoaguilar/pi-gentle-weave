import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FilesUi } from "../../extensions/files.ts";
import type { TestRepo } from "../core/git/helpers.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";

export const theme = {
  fg: (_role: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
};

export function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes the panel emits
  return String(text).replace(/\x1b\[[0-9;]*m/g, "");
}

function visibleWidthOf(value: string): number {
  return [...stripAnsi(value)].length;
}

export const helpers = {
  visibleWidth: visibleWidthOf,
  truncateToWidth: (value: string, width: number, ellipsis = ""): string => {
    const text = stripAnsi(value);
    if (width <= 0) return "";
    const chars = [...text];
    if (chars.length <= width) return value;
    const mark = [...String(ellipsis)];
    return `${chars.slice(0, Math.max(0, width - mark.length)).join("")}${mark.join("")}`;
  },
  wrapTextWithAnsi: (value: string, width: number): string[] => {
    if (width <= 0) return [String(value)];
    if (visibleWidthOf(value) <= width) return [String(value)];
    const chars = [...stripAnsi(value)];
    const rows: string[] = [];
    while (chars.length > width) rows.push(chars.splice(0, width).join(""));
    rows.push(chars.join(""));
    return rows;
  },
  isKeyRelease: () => false,
  matchesKey: (data: string, name: string): boolean => {
    const raw: Record<string, string> = {
      "\u001b[A": "up",
      "\u001b[B": "down",
      "\u001b[C": "right",
      "\u001b[D": "left",
      "\r": "enter",
      "\u001b": "escape",
      "\t": "tab",
      "\u0005": "ctrl+e",
      "\u000f": "ctrl+o",
      "\u000e": "ctrl+n",
      "\u0015": "ctrl+u",
      "\u000a": "ctrl+j",
    };
    return data === name || raw[data] === name;
  },
};

export interface Mounted {
  component: {
    render(width: number): string[];
    handleInput(data: string): void;
    dispose?: () => void;
  };
  options: unknown;
}

export function mountHost({ rows = 40 }: { rows?: number } = {}) {
  const mounts: Mounted[] = [];
  const events: string[] = [];
  const renders: Array<{ force: boolean; stopped: boolean }> = [];
  const pasted: string[] = [];
  const notifications: Array<[string | undefined, string]> = [];
  const tui = {
    terminal: { rows },
    stopped: false,
    stops: [] as unknown[],
    stop(options: unknown) {
      tui.stopped = true;
      events.push("stop");
      tui.stops.push(options);
    },
    start() {
      tui.stopped = false;
      events.push("start");
    },
    requestRender(force?: boolean) {
      renders.push({ force: force === true, stopped: tui.stopped });
      events.push(force === true ? "render:force" : "render");
    },
  };
  const ui = {
    notify: (text: string, level?: string) => {
      notifications.push([level, text]);
    },
    pasteToEditor: (text: string) => {
      pasted.push(text);
    },
    custom: (
      factory: (tui: unknown, theme: unknown, keys: unknown, done: unknown) => unknown,
      options: unknown,
    ) =>
      new Promise((resolve) => {
        const component = factory(tui, theme, {}, (value: unknown) => resolve(value));
        mounts.push({
          component: component as Mounted["component"],
          options,
        });
      }),
  };
  return { tui, mounts, events, renders, pasted, notifications, ui };
}

export function ctxFor(
  repo: string,
  ui: FilesUi,
  options: { sessionId?: string; registeredRoots?: string[] } = {},
) {
  const sessionId = options.sessionId ?? "thread-1";
  const registeredRoots = options.registeredRoots ?? [];
  return {
    cwd: repo,
    ui,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () =>
        registeredRoots.map((root) => ({
          type: "custom",
          customType: "gentle-pi.session-worktree/v1",
          data: { sessionId, root, evidence: "session:tool" },
        })),
    },
  };
}

export async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function rowsOf(component: Mounted["component"], width = 120): string[] {
  return component.render(width).map((line) => stripAnsi(line));
}

export function textOf(component: Mounted["component"], width = 120): string {
  return rowsOf(component, width).join("\n");
}

export function scopeLabels(component: Mounted["component"]): string[] {
  return rowsOf(component)
    .filter((row) => row.startsWith("│ ") && row.endsWith(" │"))
    .map((row) => row.slice(2, -2).replace(/\s+/g, " ").trimStart().replace(/^▸ /, "").trim());
}

export function scopeRowCount(component: Mounted["component"], label: string): number {
  return scopeLabels(component).filter(
    (row) =>
      row === label ||
      (row.startsWith(`${label} ±`) && /^±\d+ files?$/.test(row.slice(label.length + 1))),
  ).length;
}

/** A repository with `main`, one commit, and the two fixture files the panel reads. */
export async function makePanelRepo(fixture: TestRepo, branch = "main"): Promise<string> {
  const repo = fixture.repo;
  await git(repo, ["checkout", "-q", "-B", branch]);
  await writeFileAt(repo, "a.js", "const x = 1;\n");
  await writeFileAt(repo, "README.md", "# fixture\n");
  await commitAll(repo, "init");
  return repo;
}

export async function addPanelWorktree(
  fixture: TestRepo,
  name: string,
  branch: string,
  base = "main",
): Promise<string> {
  const target = `${fixture.root}/${name}`;
  await git(fixture.repo, ["worktree", "add", "-q", "-b", branch, target, base]);
  await writeFileAt(target, "x.js", "const y = 2;\n");
  return target;
}

/** Seed a temp workspace registry with the given worker child paths and point the extension at it. */
export function seedWorkerChildren(fixture: TestRepo, childPaths: readonly string[]): void {
  const stateDir = join(fixture.root, "registry-state");
  mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(join(stateDir, "registry.db"));
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, path TEXT, parent_workspace_id TEXT, kind TEXT)",
    );
    const insert = db.prepare(
      "INSERT OR REPLACE INTO workspaces (id, path, parent_workspace_id, kind) VALUES (?, ?, ?, ?)",
    );
    childPaths.forEach((child, index) => {
      insert.run(`child-${index}`, child, "parent-1", "worker");
    });
  } finally {
    db.close();
  }
  process.env.PI_WORKSPACES_STATE_DIR = stateDir;
}

import { join } from "node:path";
import type { FilesUi } from "../../extensions/files.ts";
import { commitAll, git, type TestRepo, writeFileAt } from "../core/git/helpers.ts";
import { mountHost as filesMountHost } from "../files/helpers.ts";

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
      "\u000f": "ctrl+o",
      "\u000e": "ctrl+n",
      "\u0015": "ctrl+u",
      "\u000a": "ctrl+j",
    };
    return data === name || raw[data] === name;
  },
};

export function mountHost(options: { rows?: number } = {}) {
  const host = filesMountHost(options);
  // `/odd` needs the select surface for its degraded menu; keep it optional.
  (host.ui as unknown as { select?: unknown }).select = undefined;
  return host;
}

export function ctxFor(
  repo: string,
  ui: FilesUi,
  options: { sessionId?: string; registeredRoots?: string[] } = {},
) {
  const sessionId = options.sessionId ?? "thread-odd";
  const registeredRoots = options.registeredRoots ?? [];
  const entries = registeredRoots.map((root) => ({
    type: "custom",
    customType: "gentle-pi.session-worktree/v1",
    data: { sessionId, root, evidence: "session:tool" },
  }));
  return {
    cwd: repo,
    ui,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
      getEntries: () => entries,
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

export function rowsOf(component: { render(width: number): string[] }, width = 120): string[] {
  return component.render(width).map((line) => stripAnsi(line));
}

export function textOf(component: { render(width: number): string[] }, width = 120): string {
  return rowsOf(component, width).join("\n");
}

export interface ListRow {
  focused: boolean;
  label: string;
  meta: string;
}

export function listRows(component: { render(width: number): string[] }, width = 120): ListRow[] {
  const rows: ListRow[] = [];
  for (const line of rowsOf(component, width)) {
    if (!line.startsWith("│ ")) continue;
    const left = line.split("│")[1] ?? "";
    const cell = left.trim();
    if (cell === "" || cell.startsWith("›") || cell.startsWith("↑")) continue;
    const focused = left.includes("▸");
    const text = cell.replace(/^\s*▸\s*/, "").trim();
    const split = /^(.*?)\s{2,}(\S.*)$/.exec(text);
    rows.push(
      split === null
        ? { focused, label: text, meta: "" }
        : { focused, label: (split[1] ?? "").trim(), meta: (split[2] ?? "").trim() },
    );
  }
  return rows;
}

export function rowLabels(component: { render(width: number): string[] }, width = 120): string[] {
  return listRows(component, width).map((row) => row.label);
}

export function focusedRow(
  component: { render(width: number): string[] },
  width = 120,
): ListRow | undefined {
  return listRows(component, width).find((row) => row.focused);
}

export async function makeOddRepo(fixture: TestRepo): Promise<string> {
  const repo = fixture.repo;
  await git(repo, ["checkout", "-q", "-B", "main"]);
  await writeFileAt(
    repo,
    "odd/tasks/main-odd.md",
    "# Main ODD\n\n## Specs\n\n- S1: main scope\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | done |\n\nBODY-MAIN-ODD\n",
  );
  await commitAll(repo, "init odd");
  return repo;
}

export async function addOddWorktree(
  fixture: TestRepo,
  name: string,
  branch: string,
  oddName: string,
  body: string,
  commit = true,
): Promise<{ root: string; oddPath: string }> {
  const root = join(fixture.root, name);
  await git(fixture.repo, ["worktree", "add", "-q", "-b", branch, root, "main"]);
  const oddPath = join(root, "odd", "tasks", `${oddName}.md`);
  await writeFileAt(
    root,
    `odd/tasks/${oddName}.md`,
    `# ${oddName}\n\n## Specs\n\n- S1: ${oddName}\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | todo |\n\n${body}\n`,
  );
  if (commit) await commitAll(root, `add ${oddName}`);
  return { root, oddPath };
}

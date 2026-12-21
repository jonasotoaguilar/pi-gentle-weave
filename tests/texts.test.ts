/**
 * The words the plugin says to the user and the model name only things that exist.
 *
 * A shortcut moved and a key was removed while the messages and the documentation kept naming the
 * old ones. These checks read the sources, not a hand-kept list: the commands and the shortcut come
 * from what the extension registers, and every mention anywhere in the shipped texts has to match.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import filesExtension from "../extensions/files.ts";
import oddExtension from "../extensions/odd.ts";
import { install } from "../extensions/pi-workspaces.ts";
import { createFakePi } from "./pi/fake.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Shipped texts: code, the README and the documentation (not the work records under `odd/`). */
function shippedFiles(): string[] {
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      if (entry === "node_modules" || entry === "research" || entry.startsWith(".")) continue;
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) visit(path);
      else if (/\.(ts|md)$/.test(entry)) found.push(path);
    }
  };
  for (const directory of ["lib", "extensions", "docs"]) visit(join(root, directory));
  found.push(join(root, "README.md"), join(root, "PRD.md"));
  return found;
}

function mentions(pattern: RegExp): Array<{ file: string; match: string }> {
  const out: Array<{ file: string; match: string }> = [];
  for (const path of shippedFiles()) {
    for (const match of readFileSync(path, "utf8").matchAll(pattern)) {
      out.push({ file: relative(root, path), match: match[0] });
    }
  }
  return out;
}

async function registered(): Promise<{ commands: string[]; shortcuts: string[] }> {
  // A host with gentle-pi installed (its settings declare the package): the
  // entries refuse to load without it.
  const pi = createFakePi({ settings: { packages: ["npm:gentle-pi"] } });
  const extension = install(pi);
  try {
    filesExtension(pi as unknown as Parameters<typeof filesExtension>[0]);
    oddExtension(pi as unknown as Parameters<typeof oddExtension>[0]);
    return { commands: [...pi.commands.keys()], shortcuts: [...pi.shortcuts.keys()] };
  } finally {
    await extension.close();
  }
}

describe("texts name what exists", () => {
  it("mentions only commands the extension registers", async () => {
    const { commands } = await registered();
    const known = new Set(commands.map((name) => `/${name}`));
    // `/workspace-status`-style tokens only: a path such as `/workspace/` is not a command.
    const unknown = mentions(/(?<![\w./-])\/(?:workspace(?:-[a-z]+)?|odd)(?![\w/-])/g).filter(
      ({ match }) => !known.has(match),
    );
    expect(unknown).toEqual([]);
  });

  it("mentions only the shortcut the extension registers", async () => {
    const { shortcuts } = await registered();
    expect(shortcuts.length).toBeGreaterThan(0);
    const stale = mentions(/\balt\+[a-z]\b/g).filter(({ match }) => !shortcuts.includes(match));
    expect(stale).toEqual([]);
  });

  it("does not send the user to a key that does not exist", () => {
    expect(mentions(/press V\b|`V` diagnostic/g)).toEqual([]);
    expect(mentions(/press N\b/g)).toEqual([]);
  });

  it("mentions no renamed reconciliation tool", () => {
    expect(mentions(/worker_reconcile/g)).toEqual([]);
  });

  it("does not mention the removed inspect action in the candidate_changes surface", () => {
    expect(mentions(/candidate_changes[^\n]*inspect|inspect[^\n]*candidate_changes/g)).toEqual([]);
  });
});

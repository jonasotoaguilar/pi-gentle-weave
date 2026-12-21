import { describe, expect, it } from "vitest";
import prPublishExtension from "../../extensions/chained-pr.ts";
import filesExtension from "../../extensions/files.ts";
import oddExtension from "../../extensions/odd.ts";
import piWorkspaces from "../../extensions/pi-workspaces.ts";
import {
  GENTLE_PI_INSTALL_COMMAND,
  GENTLE_PI_MISSING_MESSAGE,
  gentlePiPresent,
  requireGentlePi,
} from "../../lib/gentle-pi-requirement.ts";

function tool(name: string, source = "npm:other", path = "/x/other/tool.ts") {
  return {
    name,
    description: "",
    parameters: {},
    exposure: "direct",
    sourceInfo: { source, path, scope: "user", origin: "package" },
  };
}

describe("gentle-pi requirement probe", () => {
  it("is absent on a plain host with no gentle-pi tool, command, package or arg", () => {
    expect(
      gentlePiPresent({
        host: {
          getAllTools: () => [tool("read")],
          getCommands: () => [],
          getSettings: () => ({ packages: ["npm:pi-btw"] }),
        },
        argv: ["pi"],
      }),
    ).toBe(false);
    // A hostile host that throws on every probe is absent, never an exception.
    expect(
      gentlePiPresent({
        host: {
          getAllTools: () => {
            throw new Error("tools");
          },
          getCommands: () => {
            throw new Error("commands");
          },
          getSettings: () => {
            throw new Error("settings");
          },
        },
        argv: [],
      }),
    ).toBe(false);
  });

  it("detects gentle-pi from a tool source or path, a gentle-pi tool name, a command source, settings packages or an -e argument", () => {
    expect(
      gentlePiPresent({
        host: { getAllTools: () => [tool("ask_user_question", "npm:gentle-pi")] },
        argv: [],
      }),
    ).toBe(true);
    expect(
      gentlePiPresent({
        host: {
          getAllTools: () => [
            tool("some_tool", "npm:other", "/home/me/.pi/agent/git/g/gentle-shell/extensions/x.ts"),
          ],
        },
        argv: [],
      }),
    ).toBe(true);
    expect(gentlePiPresent({ host: { getAllTools: () => [tool("gentle_todo")] }, argv: [] })).toBe(
      true,
    );
    expect(
      gentlePiPresent({
        host: {
          getCommands: () => [
            {
              name: "gentle:guide",
              sourceInfo: { source: "npm:gentle-pi", path: "/x/gentle-pi/extensions/guide.ts" },
            },
          ],
        },
        argv: [],
      }),
    ).toBe(true);
    expect(
      gentlePiPresent({ host: { getSettings: () => ({ packages: ["npm:gentle-pi"] }) }, argv: [] }),
    ).toBe(true);
    expect(
      gentlePiPresent({
        host: {
          getSettings: () => ({ packages: ["git:github.com/Gentleman-Programming/gentle-shell"] }),
        },
        argv: [],
      }),
    ).toBe(true);
    expect(
      gentlePiPresent({
        host: {},
        argv: ["node", "pi", "-e", "/opt/packages/gentle-pi"],
        readPackageName: () => "gentle-pi",
      }),
    ).toBe(true);
  });
});

function recordingHost(options: { withGentlePi: boolean }) {
  const commands = new Map<string, unknown>();
  const tools = new Map<string, unknown>();
  const shortcuts = new Map<string, unknown>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const host = {
    getAllTools: () =>
      options.withGentlePi ? [tool("ask_user_question", "npm:gentle-pi")] : [tool("read")],
    getCommands: () => [],
    getSettings: () => ({ packages: options.withGentlePi ? ["npm:gentle-pi"] : [] }),
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand: (name: string, definition: unknown) => commands.set(name, definition),
    registerTool: (definition: { name?: string }) =>
      tools.set(String(definition?.name), definition),
    registerShortcut: (key: string, definition: unknown) => shortcuts.set(key, definition),
  };
  return { host, commands, tools, shortcuts, handlers };
}

describe("extension entry gate", () => {
  it("registers nothing but the startup warning when gentle-pi is absent", async () => {
    const { host, commands, tools, shortcuts, handlers } = recordingHost({
      withGentlePi: false,
    });
    piWorkspaces(host as never);
    expect([...commands.keys()]).toEqual([]);
    expect([...tools.keys()]).toEqual([]);
    expect([...shortcuts.keys()]).toEqual([]);
    expect([...handlers.keys()]).toEqual(["session_start"]);
    const notes: Array<{ message: string; kind: string | undefined }> = [];
    for (const handler of handlers.get("session_start") ?? []) {
      await handler(
        { type: "session_start" },
        { ui: { notify: (message: string, kind?: string) => notes.push({ message, kind }) } },
      );
    }
    expect(notes).toEqual([{ message: GENTLE_PI_MISSING_MESSAGE, kind: "warning" }]);
    expect(GENTLE_PI_MISSING_MESSAGE).toContain(GENTLE_PI_INSTALL_COMMAND);
    expect(GENTLE_PI_INSTALL_COMMAND).toBe("pi install npm:gentle-pi");
  });

  it("loads the plugin normally when gentle-pi is present", () => {
    const { host, commands } = recordingHost({ withGentlePi: true });
    piWorkspaces(host as never);
    expect(commands.has("workspace")).toBe(true);
    expect(commands.has("content-quality")).toBe(true);
  });

  it("keeps the sibling entries off too when gentle-pi is absent on a probeable host", () => {
    for (const entry of [
      (host: unknown) => filesExtension(host as never),
      (host: unknown) => oddExtension(host),
      (host: unknown) => prPublishExtension(host as never),
    ]) {
      const { host, commands, tools, shortcuts, handlers } = recordingHost({ withGentlePi: false });
      entry(host);
      expect([...commands.keys()]).toEqual([]);
      expect([...tools.keys()]).toEqual([]);
      expect([...shortcuts.keys()]).toEqual([]);
      expect([...handlers.keys()].filter((event) => event !== "session_start")).toEqual([]);
    }
  });

  it("passes through so a minimal host stub without Pi probe methods keeps its wiring", () => {
    const minimal = { registerCommand: () => {}, registerShortcut: () => {}, on: () => {} };
    expect(requireGentlePi({ host: minimal as never, argv: [] })).toBe(true);
    expect(gentlePiPresent({ host: minimal as never, argv: [] })).toBe(false);
  });
});

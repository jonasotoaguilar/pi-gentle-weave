import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defaultConfig, type WorkspaceConfig } from "../../../lib/config.ts";

const configuration = fileURLToPath(new URL("../../../docs/configuration.md", import.meta.url));

/** A documented key is either consumed or explicitly declared inert, with its reason. */
const INERT_MARKER = /intentionally inert/i;

/** Documented configuration keys with the table row that documents each one. */
function documentedKeys(doc: string): { key: string; row: string }[] {
  const keys: { key: string; row: string }[] = [];
  let section = "";
  for (const line of doc.split("\n")) {
    const heading = /^#{2,4} (.+)$/.exec(line);
    if (heading !== null) {
      section = (heading[1] ?? "").replaceAll("`", "").trim();
      continue;
    }
    // Hook definition fields are hook properties, not extension configuration keys.
    if (section === "hooks") continue;
    const key = /^\| `([A-Za-z][\w.]*)` \|/.exec(line)?.[1];
    if (key !== undefined) keys.push({ key, row: line });
  }
  return keys;
}

function resolves(config: WorkspaceConfig, key: string): boolean {
  let value: unknown = config;
  for (const part of key.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, part)) return false;
    value = (value as Record<string, unknown>)[part];
  }
  return true;
}

describe("documented configuration", () => {
  it("ships the documented relocation and debug defaults", () => {
    expect(defaultConfig.relocation.deferred).toBe(true);
    expect(defaultConfig.debug).toBe(false);
  });

  it("documents the shipped provisioning defaults and fallback behaviour", async () => {
    expect(defaultConfig.provisioning).toEqual({
      allowlist: [
        ".env",
        ".env.*",
        ".npmrc",
        ".yarnrc",
        ".yarnrc.yml",
        ".pnpmrc",
        "config/master.key",
        "config/credentials/*.key",
        "GoogleService-Info.plist",
        "google-services.json",
      ],
      dependencyDirs: [
        "node_modules",
        ".venv",
        "venv",
        "vendor",
        "target",
        "deps",
        "_build",
        ".build",
        ".gradle",
        ".terraform",
      ],
      nodeModules: "symlink",
    });
    const doc = await readFile(configuration, "utf8");

    expect(doc).toContain(
      '| `provisioning.allowlist` | string[] | `[".env", ".env.*", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmrc", "config/master.key", "config/credentials/*.key", "GoogleService-Info.plist", "google-services.json"]` |',
    );
    expect(doc).toContain(
      '| `provisioning.dependencyDirs` | string[] | `["node_modules", ".venv", "venv", "vendor", "target", "deps", "_build", ".build", ".gradle", ".terraform"]` |',
    );
    expect(doc).toContain(
      '| `provisioning.nodeModules` | `"private"` \\| `"clone"` \\| `"symlink"` | `"symlink"` |',
    );
    expect(doc).toContain("real `node_modules` directory");
    expect(doc).toContain("falls back");
    expect(doc).toContain("safe basenames");
  });

  it("never claims an implemented capability is missing", async () => {
    const doc = await readFile(configuration, "utf8");

    expect(doc).not.toMatch(/no debug log sink/i);
    expect(doc).not.toMatch(/does not change behavior yet/i);
    expect(doc).toContain("applyPendingMoves");
    expect(doc).toContain("debug.log");
  });

  it("documents the role policy defaults that the code ships", async () => {
    const doc = await readFile(configuration, "utf8");

    for (const [role, policy] of Object.entries(defaultConfig.rolePolicies)) {
      expect(doc).toContain(`| \`rolePolicies.${role}\` | \`"${policy}"\` |`);
    }
  });

  it("documents only keys that either take effect or say they are intentionally inert", async () => {
    const doc = await readFile(configuration, "utf8");
    const keys = documentedKeys(doc);

    expect(keys.map((entry) => entry.key)).toContain("relocation.deferred");
    for (const { key, row } of keys) {
      if (resolves(defaultConfig, key)) continue;
      const reason = row.split(INERT_MARKER)[1]?.replace(/\|/g, "").trim() ?? "";
      expect(
        { key, inertWithReason: INERT_MARKER.test(row) && reason.length > 10 },
        `documented configuration key "${key}" neither exists in WorkspaceConfig nor is documented as intentionally inert with a reason`,
      ).toEqual({ key, inertWithReason: true });
    }
  });
});

import { access, appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CodeIndexAdapter,
  IncrementalSyncResult,
  IndexCompatibility,
} from "../../../src/core/indexadapter/index.ts";
import {
  defaultIndexAdapters,
  detectAdapter,
  invalidateAfterReconcile,
  prepareIndex,
} from "../../../src/core/indexadapter/index.ts";

const roots: string[] = [];

async function tempDir(prefix = "pi-ws-index-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

interface FakeOptions {
  schemaVersion?: string;
  toolVersion?: string;
  failExport?: boolean;
}

class FakeAdapter implements CodeIndexAdapter {
  readonly name = "fake-index";
  readonly schemaVersion: string;
  readonly toolVersion: string;
  readonly failExport: boolean;
  exportCalls = 0;
  syncCalls = 0;
  exportDestinations: string[] = [];

  constructor(options: FakeOptions = {}) {
    this.schemaVersion = options.schemaVersion ?? "1";
    this.toolVersion = options.toolVersion ?? "1.0.0";
    this.failExport = options.failExport ?? false;
  }

  async detect(path: string): Promise<boolean> {
    return exists(join(path, "index.db"));
  }

  async exportConsistent(path: string, dest: string): Promise<void> {
    this.exportCalls += 1;
    this.exportDestinations.push(dest);
    if (this.failExport) throw new Error("export failed hard");
    await mkdir(dest, { recursive: true });
    await writeFile(join(dest, "index.db"), await readFile(join(path, "index.db")));
    // A consistent export copies the index's own metadata verbatim; validation then decides reuse.
    await writeFile(join(dest, "schema.json"), await readFile(join(path, "schema.json")));
  }

  async incrementalSync(path: string): Promise<IncrementalSyncResult> {
    this.syncCalls += 1;
    await appendFile(join(path, "index.db"), "delta");
    return { added: 1, removed: 0 };
  }

  async validate(path: string): Promise<IndexCompatibility> {
    const declared = JSON.parse(await readFile(join(path, "schema.json"), "utf8")) as {
      schemaVersion: string;
      toolVersion: string;
    };
    if (declared.toolVersion !== this.toolVersion) {
      return { compatible: false, reason: `tool version ${declared.toolVersion} is unsupported` };
    }
    if (declared.schemaVersion !== this.schemaVersion) {
      return {
        compatible: false,
        reason: `schema version ${declared.schemaVersion} is unsupported`,
      };
    }
    return { compatible: true };
  }
}

async function makeParent(
  adapter: FakeAdapter,
  written: { schemaVersion?: string; toolVersion?: string } = {},
): Promise<string> {
  const parent = await tempDir();
  await writeFile(join(parent, "index.db"), "index");
  await writeFile(
    join(parent, "schema.json"),
    JSON.stringify({
      schemaVersion: written.schemaVersion ?? adapter.schemaVersion,
      toolVersion: written.toolVersion ?? adapter.toolVersion,
    }),
  );
  return parent;
}

describe("index adapter registry", () => {
  it("is empty by default", async () => {
    expect(defaultIndexAdapters).toEqual([]);
    const path = await tempDir();
    expect(await detectAdapter(defaultIndexAdapters, path)).toBeUndefined();
  });

  it("detects the first adapter that recognizes a path", async () => {
    const adapter = new FakeAdapter();
    const parent = await makeParent(adapter);
    expect(await detectAdapter([adapter], parent)).toBe(adapter);
    expect(await detectAdapter([adapter], await tempDir())).toBeUndefined();
  });
});

describe("prepareIndex", () => {
  it("reports absent when no adapter is configured", async () => {
    expect(await prepareIndex(undefined, await tempDir(), await tempDir())).toEqual({
      status: "absent",
    });
  });

  it("does not export a live database the adapter cannot detect", async () => {
    const adapter = new FakeAdapter();
    const parent = await tempDir();
    const child = await tempDir();
    const result = await prepareIndex(adapter, parent, child);
    expect(result).toEqual({ status: "absent" });
    expect(adapter.exportCalls).toBe(0);
    expect(await exists(join(child, "index.db"))).toBe(false);
  });

  it("exports a consistent copy and runs incremental sync in the child", async () => {
    const adapter = new FakeAdapter();
    const parent = await makeParent(adapter);
    const child = await tempDir();

    const result = await prepareIndex(adapter, parent, child);

    expect(result).toEqual({ status: "exported", adapter: "fake-index", path: child });
    expect(adapter.exportCalls).toBe(1);
    expect(adapter.exportDestinations).toEqual([child]);
    expect(adapter.syncCalls).toBe(1);
    expect(await readFile(join(child, "index.db"), "utf8")).toBe("indexdelta");
    expect(result.status === "exported" ? result.path : null).toBe(child);
  });

  it("falls back to rebuild_required when the schema is unsupported", async () => {
    const adapter = new FakeAdapter({ schemaVersion: "2" });
    const parent = await makeParent(adapter, { schemaVersion: "1" });
    const child = await tempDir();

    const result = await prepareIndex(adapter, parent, child);

    expect(result.status).toBe("rebuild_required");
    expect(result.status === "rebuild_required" ? result.reason : "").toContain("schema");
    expect(adapter.syncCalls).toBe(0);
  });

  it("falls back to rebuild_required when the export fails", async () => {
    const adapter = new FakeAdapter({ failExport: true });
    const parent = await makeParent(adapter);
    const child = await tempDir();

    const result = await prepareIndex(adapter, parent, child);

    expect(result.status).toBe("rebuild_required");
    expect(result.status === "rebuild_required" ? result.reason : "").toContain("export");
    expect(adapter.syncCalls).toBe(0);
  });

  it("treats an invalidated parent index as rebuild_required", async () => {
    const adapter = new FakeAdapter();
    const parent = await makeParent(adapter);
    const child = await tempDir();

    expect(await invalidateAfterReconcile(adapter, parent)).toBe(true);
    const result = await prepareIndex(adapter, parent, child);

    expect(result.status).toBe("rebuild_required");
    expect(result.status === "rebuild_required" ? result.reason : "").toContain("invalidated");
    expect(adapter.exportCalls).toBe(0);
  });

  it("reports no invalidation when no adapter or index exists", async () => {
    expect(await invalidateAfterReconcile(undefined, await tempDir())).toBe(false);
    expect(await invalidateAfterReconcile(new FakeAdapter(), await tempDir())).toBe(false);
  });
});

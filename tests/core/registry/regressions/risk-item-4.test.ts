import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each(["concurrency", "registry"])(
  "registry risk item 4: %s",
  (group) => {
    const dir = mkdtempSync(join(tmpdir(), "registry-risk-"));
    try {
      const script = join(dir, "probe.mjs");
      copyFileSync(new URL("./risk-item-4.fixture", import.meta.url), script);
      const result = spawnSync(process.execPath, ["--experimental-strip-types", script, group], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  12_000,
);

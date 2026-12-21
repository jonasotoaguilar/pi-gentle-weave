import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { install } from "../../extensions/pi-workspaces.ts";
import { changesFromToolResult } from "../../lib/content-quality/extract/changes.ts";
import { setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi } from "./fake.ts";

const file = "src/limits.ts";
const before = "// Previous prose.";
const after = "// const delay = 3;";

let previousGlobalFile: string | undefined;
let absentGlobalFile = "";
beforeAll(() => {
  previousGlobalFile = process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE;
  absentGlobalFile = join(tmpdir(), `s8-content-quality-global-${process.pid}.json`);
  process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE = absentGlobalFile;
});
afterAll(() => {
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE;
  else process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE = previousGlobalFile;
});
const begin = ["*** Begin Patch", `*** Update File: ${file}`, "@@", `-${before}`, `+${after}`];
const unified = [
  `diff --git a/${file} b/${file}`,
  `--- a/${file}`,
  `+++ b/${file}`,
  "@@ -1 +1 @@",
  `-${before}`,
  `+${after}`,
  "",
].join("\n");
const cases = [
  ["suffix", [...begin, "*** End PatchXYZ"].join("\n"), 0],
  ["suffix plus spaces", [...begin, "*** End PatchXYZ   "].join("\n"), 0],
  ["exact terminator", [...begin, "*** End Patch"].join("\n"), 1],
  ["exact terminator with spaces", [...begin, "*** End Patch   ", ""].join("\n"), 1],
  ["unified diff", unified, 1],
  ["absent", begin.join("\n"), 0],
  ["truncated", [...begin, "*** End Pat"].join("\n"), 0],
  ["empty", "", 0],
  ["garbage", "not a patch\n+// const delay = 3;\n", 0],
] as const;

for (const toolName of ["patch", "apply_patch"]) {
  for (const [name, patch, expected] of cases) {
    test(`${toolName}: ${name}`, async () => {
      const fixture = await setupLifecycle();
      let installed: ReturnType<typeof install> | undefined;
      try {
        mkdirSync(join(fixture.repo, "src"), { recursive: true });
        const target = join(fixture.repo, file);
        writeFileSync(target, `${expected === 0 ? before : after}\n`);
        const hash = () => createHash("sha256").update(readFileSync(target)).digest("hex");
        const initial = hash();
        const pi = createFakePi({
          settings: { piWorkspaces: { contentQuality: { enabled: true } } },
        });
        installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
        const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
        await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
        const event = {
          type: "tool_result" as const,
          toolName,
          toolCallId: name,
          input: { patch },
          content: [],
          isError: false,
        };
        const hunks = changesFromToolResult(event);
        assert.equal(await pi.fire("tool_result", event, ctx), undefined);
        const messages = pi.sentMessages.filter(
          (message) => message.customType === "pi-workspaces.content-quality",
        );
        assert.equal(hash(), initial);
        assert.deepEqual(
          [hunks.length, messages.length],
          [expected, expected],
          "[hunks, content-quality messages]",
        );
        if (expected === 1) {
          assert.deepEqual(hunks, [{ file, added: after, oldText: before, newText: after }]);
          assert.equal(
            (messages[0]?.options as { deliverAs?: string } | undefined)?.deliverAs,
            "steer",
          );
          assert.match(String(messages[0]?.content), /- error L1 /);
        }
      } finally {
        await installed?.close();
        await fixture.cleanup();
      }
    });
  }
}

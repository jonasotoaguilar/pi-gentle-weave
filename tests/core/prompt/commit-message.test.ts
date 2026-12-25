import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commitGuardViolations } from "../../../lib/chained-pr/commit-guard.ts";
import {
  COMMIT_MESSAGE_REMINDER_TYPE,
  createCommitMessageReminder,
  hasCommitMessageReminder,
  loadCommitMessagePrompt,
  placeCommitMessageReminders,
  requestMessagePosition,
} from "../../../lib/prompt/commit-message.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const assetPath = join(root, "assets", "prompt", "commit-message.md");

function readAsset(): string {
  return readFileSync(assetPath, "utf8");
}

const system = { role: "system", content: "BASE", timestamp: 1 };
const user = { role: "user", content: "hello", timestamp: 2 };
const assistant = { role: "assistant", content: "reply", timestamp: 3 };

describe("commit message prompt asset", () => {
  it("is only the '## Commit message' section with the format template", () => {
    expect(readAsset().trim()).toBe(
      "## Commit message\n\n```\ntype(scope): description\n\nWhat and why:\n\nHow it was tested:\n\nRisk: <risk>\n```",
    );
  });

  it("ships a template that becomes guard-valid when its placeholders are filled", () => {
    const fence = /```[^\n]*\n([\s\S]*?)```/.exec(readAsset());
    expect(fence?.[1]).toBeTruthy();
    const filled = (fence?.[1] ?? "")
      .replace("type(scope): description", "feat(core): add export")
      .replace("What and why:\n", "What and why:\nAdd the export.\n")
      .replace("How it was tested:\n", "How it was tested:\nRan the focused tests.\n")
      .replace("<risk>", "none");
    expect(commitGuardViolations(`git commit -m '${filled.replace(/'/g, "'\\''")}'`, root)).toEqual(
      [],
    );
  });

  it("loads the asset relative to the module", () => {
    expect(loadCommitMessagePrompt()).toBe(readAsset().trim());
  });

  it("fails open (null) when the asset cannot be read", () => {
    expect(
      loadCommitMessagePrompt(() => {
        throw new Error("missing");
      }),
    ).toBeNull();
  });
});

describe("requestMessagePosition", () => {
  it("keys a message by role, customType and timestamp, and undefined as empty", () => {
    expect(requestMessagePosition(user)).toBe("user||2");
    expect(requestMessagePosition({ role: "custom", customType: "x", timestamp: 9 })).toBe(
      "custom|x|9",
    );
    expect(requestMessagePosition(undefined)).toBe("");
  });
});

describe("createCommitMessageReminder / hasCommitMessageReminder", () => {
  it("creates a hidden custom reminder recording its predecessor and timestamp", () => {
    const reminder = createCommitMessageReminder("PROMPT", user, 42);
    expect(reminder).toEqual({
      role: "custom",
      customType: COMMIT_MESSAGE_REMINDER_TYPE,
      content: "PROMPT",
      display: false,
      details: { after: "user||2", at: 42 },
      timestamp: 42,
    });
    expect(COMMIT_MESSAGE_REMINDER_TYPE).toBe("pi-gentle-weave.commit-message");
    expect(hasCommitMessageReminder([system, user, reminder])).toBe(true);
    expect(hasCommitMessageReminder([system, user])).toBe(false);
    expect(hasCommitMessageReminder([{ role: "custom", customType: "other", content: "x" }])).toBe(
      false,
    );
  });
});

describe("placeCommitMessageReminders", () => {
  it("moves a persisted reminder back after its recorded predecessor with its recorded timestamp", () => {
    const reminder = createCommitMessageReminder("PROMPT", user, 42);
    const persisted = { ...reminder, timestamp: 99 };
    const transcript = [system, user, assistant, persisted];
    const placed = placeCommitMessageReminders(transcript);
    expect(placed).toEqual([system, user, reminder, assistant]);
    // Input array and messages are never mutated.
    expect(transcript).toEqual([system, user, assistant, persisted]);
  });

  it("is a no-op (undefined) when the reminder is already placed", () => {
    const reminder = createCommitMessageReminder("PROMPT", user, 42);
    expect(placeCommitMessageReminders([system, user, reminder])).toBeUndefined();
    expect(placeCommitMessageReminders([system, user])).toBeUndefined();
  });

  it("leaves a reminder whose predecessor is gone, or with no placement, where it is", () => {
    const orphan = createCommitMessageReminder("PROMPT", user, 42);
    expect(placeCommitMessageReminders([system, assistant, orphan])).toBeUndefined();
    const unplaced = { role: "custom", customType: COMMIT_MESSAGE_REMINDER_TYPE, content: "P" };
    expect(placeCommitMessageReminders([system, user, unplaced])).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import {
  ANCHORS_V1,
  composeSystemPrompt,
  ORCHESTRATOR_BLOCK,
  VERIFY_BLOCK,
  WORKER_BLOCK,
} from "../../../src/core/prompt/index.ts";

const PARALLEL_WRITERS =
  "Parallel writers only with disjoint Allowed edit surfaces (runtime-enforced) or isolated worktrees.";
const MARKER = "<!-- pi-workspaces:v1:orchestrator -->";

const BASE_PROMPT = [
  "# Gentle Shell",
  "",
  "Follow the upstream rules.",
  "",
  "## Safety",
  "",
  "- Never force push.",
  `- ${PARALLEL_WRITERS}`,
  "- Ask before deleting.",
  "",
  "## Delegation Rules",
  "",
  "- Delegate bounded work.",
  "",
  "## Delivery",
  "",
  "- One PR.",
  "",
].join("\n");

describe("prompt blocks (PRD section 11, verbatim)", () => {
  it("exposes the orchestrator block verbatim", () => {
    expect(ORCHESTRATOR_BLOCK).toBe(
      "Managed workspace isolation is active. The orchestrator works in a persistent managed worktree. Use existing delegation tools and orchestration rules. Supported Worker and Verify agents automatically receive independent worktrees initialized from the parent's current state; Explore runs wherever the launch names and is never managed here. Independent workers may run concurrently despite overlapping file paths because their writes are isolated; semantic dependencies still require sequencing. Respect each task's allowed edit surface and existing orchestration constraints. Do not manually manage child worktrees. Workers return changes, not commits. Only the root owns staging, commits and publication. A finished worker's changes are retained in its own child worktree and are never applied to this worktree on their own: decide with workspace_reconcile, naming the integration to inspect, integrate or discard, and integrating never commits. Re-read affected files after integrating. Verify the intended integrated state. Existing ODD, review, verification and delivery requirements remain unchanged.",
    );
  });

  it("exposes the worker block verbatim", () => {
    expect(WORKER_BLOCK).toBe(
      "You are running in an isolated workspace initialized from the parent's state at delegation. Do not commit or publish. The parent decides whether to integrate your changes and they are never applied on their own; other workers cannot see your unintegrated work. Follow existing task and edit-surface constraints.",
    );
  });

  it("exposes the verify block verbatim", () => {
    expect(VERIFY_BLOCK).toBe(
      "You are running in an isolated verification workspace initialized from the requested snapshot. Return verification evidence; any source edit you make is retained for the parent to inspect and is never applied on its own. Report the tested state and any unexpected source changes.",
    );
  });

  it("keeps the blocks stable: no dynamic ids, paths or placeholders", () => {
    for (const block of [ORCHESTRATOR_BLOCK, WORKER_BLOCK, VERIFY_BLOCK]) {
      expect(block).not.toMatch(/workspace-[0-9a-z]{4}/i);
      expect(block).not.toContain("/home/");
      expect(block).not.toContain("{{");
      expect(block).not.toContain("${");
    }
  });
});

describe("composeSystemPrompt", () => {
  it("inserts the orchestrator block after the validated parallel-writers line", () => {
    const result = composeSystemPrompt(BASE_PROMPT, "orchestrator");

    expect(result.inserted).toBe(true);
    expect(result.anchor).toBe("parallel_writers");
    expect(result.prompt).toContain(ORCHESTRATOR_BLOCK);

    const anchorLine = `- ${PARALLEL_WRITERS}\n`;
    const split = BASE_PROMPT.indexOf(anchorLine) + anchorLine.length;
    expect(result.prompt.startsWith(BASE_PROMPT.slice(0, split))).toBe(true);
    expect(result.prompt.endsWith(BASE_PROMPT.slice(split))).toBe(true);

    const markerAt = result.prompt.indexOf(MARKER);
    expect(markerAt).toBeGreaterThan(result.prompt.indexOf(anchorLine));
    expect(markerAt).toBeLessThan(result.prompt.indexOf("- Ask before deleting."));
  });

  it("falls back to the Safety section when the anchor sentence disappears", () => {
    const withoutSentence = BASE_PROMPT.replace(`- ${PARALLEL_WRITERS}\n`, "");
    const result = composeSystemPrompt(withoutSentence, "orchestrator");

    expect(result.anchor).toBe("safety_heading");
    expect(result.inserted).toBe(true);

    const nextHeading = withoutSentence.indexOf("## Delegation Rules");
    expect(result.prompt.indexOf(ORCHESTRATOR_BLOCK)).toBeLessThan(
      result.prompt.indexOf("## Delegation Rules"),
    );
    expect(result.prompt.startsWith(withoutSentence.slice(0, nextHeading))).toBe(true);
    expect(result.prompt.endsWith(withoutSentence.slice(nextHeading))).toBe(true);
  });

  it("falls back to the Delegation Rules section when Safety is absent", () => {
    const base = [
      "# Base",
      "",
      "## Delegation Rules",
      "",
      "- Delegate bounded work.",
      "",
      "## Delivery",
      "",
      "- One PR.",
      "",
    ].join("\n");

    const result = composeSystemPrompt(base, "orchestrator");

    expect(result.anchor).toBe("delegation_heading");
    const nextHeading = base.indexOf("## Delivery");
    expect(result.prompt.indexOf(ORCHESTRATOR_BLOCK)).toBeLessThan(
      result.prompt.indexOf("## Delivery"),
    );
    expect(result.prompt.startsWith(base.slice(0, nextHeading))).toBe(true);
    expect(result.prompt.endsWith(base.slice(nextHeading))).toBe(true);
  });

  it("appends an independent trailing section when no anchor exists", () => {
    const base = "# Base\n\nNo anchors here.\n";
    const result = composeSystemPrompt(base, "orchestrator");

    expect(result.anchor).toBe("append");
    expect(result.inserted).toBe(true);
    expect(result.prompt.startsWith(base)).toBe(true);
    expect(result.prompt).toContain(ORCHESTRATOR_BLOCK);
    expect(result.prompt.indexOf(MARKER)).toBeGreaterThan(base.length - 1);
  });

  it("does not match a similar-but-not-exact anchor sentence", () => {
    const base = [
      "# Base",
      "",
      "## Safety",
      "",
      "- Parallel writers only with disjoint Allowed edit surfaces or isolated worktrees.",
      "",
      "## Delivery",
      "",
      "- One PR.",
      "",
    ].join("\n");

    const result = composeSystemPrompt(base, "orchestrator");
    expect(result.anchor).toBe("safety_heading");
  });

  it("is idempotent: a second composition inserts nothing", () => {
    const first = composeSystemPrompt(BASE_PROMPT, "orchestrator");
    const second = composeSystemPrompt(first.prompt, "orchestrator");

    expect(second.inserted).toBe(false);
    expect(second.anchor).toBe("none");
    expect(second.prompt).toBe(first.prompt);
    expect(first.prompt.split(MARKER)).toHaveLength(2);
  });

  it("preserves every original byte of the base prompt", () => {
    const result = composeSystemPrompt(BASE_PROMPT, "orchestrator");
    const anchorLine = `- ${PARALLEL_WRITERS}\n`;
    const split = BASE_PROMPT.indexOf(anchorLine) + anchorLine.length;
    const inserted = result.prompt.slice(
      split,
      result.prompt.length - (BASE_PROMPT.length - split),
    );

    expect(result.prompt).toBe(BASE_PROMPT.slice(0, split) + inserted + BASE_PROMPT.slice(split));
    expect(result.prompt.replace(inserted, "")).toBe(BASE_PROMPT);
  });

  it("gives each role its own block", () => {
    const worker = composeSystemPrompt(BASE_PROMPT, "worker");
    expect(worker.inserted).toBe(true);
    expect(worker.prompt).toContain(WORKER_BLOCK);
    expect(worker.prompt).not.toContain(ORCHESTRATOR_BLOCK);
    expect(worker.prompt).not.toContain(VERIFY_BLOCK);

    const verify = composeSystemPrompt(BASE_PROMPT, "verify");
    expect(verify.inserted).toBe(true);
    expect(verify.prompt).toContain(VERIFY_BLOCK);
    expect(verify.prompt).not.toContain(WORKER_BLOCK);
    expect(verify.prompt).not.toContain(ORCHESTRATOR_BLOCK);
  });

  it("adds no block for explore or unknown roles", () => {
    for (const role of ["explore", "unknown"] as const) {
      const result = composeSystemPrompt(BASE_PROMPT, role);
      expect(result).toEqual({ prompt: BASE_PROMPT, anchor: "none", inserted: false });
    }
  });

  it("returns the base unchanged when disabled", () => {
    const result = composeSystemPrompt(BASE_PROMPT, "orchestrator", { disabled: true });
    expect(result).toEqual({ prompt: BASE_PROMPT, anchor: "none", inserted: false });
    expect(result.prompt).toBe(BASE_PROMPT);
  });

  it("treats anchors as versioned data that callers can replace", () => {
    expect(ANCHORS_V1.version).toBe("v1");
    expect(ANCHORS_V1.parallelWriters).toBe(PARALLEL_WRITERS);
    expect(ANCHORS_V1.headings).toEqual(["## Safety", "## Delegation Rules"]);

    const base = "# Base\n\nCustom anchor sentence.\nEnd.\n";
    const result = composeSystemPrompt(base, "orchestrator", {
      anchors: { ...ANCHORS_V1, parallelWriters: "Custom anchor sentence." },
    });

    expect(result.anchor).toBe("parallel_writers");
    const split = base.indexOf("Custom anchor sentence.\n") + "Custom anchor sentence.\n".length;
    expect(result.prompt.startsWith(base.slice(0, split))).toBe(true);
    expect(result.prompt.endsWith(base.slice(split))).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { createGentleShellAdapter } from "../../../lib/adapter/index.ts";

/** The adapter before discovery: the pinned agent table is what classification starts from. */
function shell() {
  return createGentleShellAdapter();
}

describe("pinned Gentle Shell agents", () => {
  it("classifies the real agent names without per-call metadata", () => {
    const adapter = shell();

    expect(adapter.classify({ agent: "gentle-ai-worker" })).toBe("worker");
    expect(adapter.classify({ agent: "jd-fix-agent" })).toBe("worker");
    expect(adapter.classify({ agent: "gentle-ai-verify" })).toBe("verify");
    expect(adapter.classify({ agent: "gentle-ai-explore" })).toBe("explore");
  });

  it("declares the capabilities of the pinned agents", () => {
    const adapter = shell();

    expect(adapter.capabilitiesFor({ agent: "gentle-ai-worker" })).toEqual({ write: true });
    expect(adapter.capabilitiesFor({ agent: "jd-fix-agent" })).toEqual({ write: true });
    expect(adapter.capabilitiesFor({ agent: "gentle-ai-explore" })).toEqual({
      readOnlyEnforced: true,
    });
    expect(adapter.capabilitiesFor({ agent: "gentle-ai-verify" })).toEqual({});
  });

  it("keeps the literal role tokens working", () => {
    const adapter = shell();

    expect(adapter.classify({ agent: "worker" })).toBe("worker");
    expect(adapter.classify({ agent: "verify" })).toBe("verify");
    expect(adapter.classify({ agent: "explore" })).toBe("explore");
    expect(adapter.capabilitiesFor({ agent: "worker" })).toEqual({});
  });

  it("classifies any agent name containing worker, case-insensitively, as worker", () => {
    const adapter = shell();

    expect(adapter.classify({ agent: "my-worker" })).toBe("worker");
    expect(adapter.classify({ agent: "worker-2" })).toBe("worker");
    expect(adapter.classify({ agent: "frontend-worker" })).toBe("worker");
    expect(adapter.classify({ agent: "Frontend-WORKER" })).toBe("worker");
    expect(adapter.classify({ agent: "gentle-ai-worker-helper" })).toBe("worker");
    expect(adapter.capabilitiesFor({ agent: "frontend-worker" })).toEqual({ write: true });
    expect(adapter.classify({ agent: "gentle-ai-verify-reviewer" })).toBe("unknown");
    expect(adapter.classify({ agent: "pre-gentle-ai-explore" })).toBe("unknown");
  });

  it("leaves the other real agents unclassified", () => {
    const adapter = shell();

    expect(adapter.classify({ agent: "gentle-ai-review" })).toBe("unknown");
    expect(adapter.classify({ agent: "jd-judge-a" })).toBe("unknown");
    expect(adapter.classify({ agent: "jd-judge-b" })).toBe("unknown");
    expect(adapter.classify({ agent: "an-agent-nobody-declared" })).toBe("unknown");
    expect(adapter.capabilitiesFor({ agent: "an-agent-nobody-declared" })).toEqual({});
  });

  it("lets the installed tool metadata refine a pinned name", () => {
    const adapter = shell();
    adapter.discover([
      {
        name: "subagent_run",
        parameters: ["agent", "workspace_root"],
        agents: { "gentle-ai-worker": { role: "explore" } },
      },
    ]);

    expect(adapter.classify({ agent: "gentle-ai-worker" })).toBe("explore");
    // A pinned name the installed tools do not mention keeps its pinned role.
    expect(adapter.classify({ agent: "gentle-ai-verify" })).toBe("verify");
  });

  it("only classifies an inline descriptor from its declared metadata", () => {
    const adapter = shell();

    expect(adapter.classify({ agent: { name: "gentle-ai-worker" } })).toBe("unknown");
    expect(adapter.classify({ agent: { name: "x", role: "verify" } })).toBe("verify");
  });
});

import { describe, expect, it } from "vitest";
import {
  rewriteLaunchPromptPaths,
  rewritePromptText,
  rewriteSources,
} from "../../lib/delegation-prompt.ts";

const parent = "/home/dev/.pi-worktrees/repo/feature-abc";
const primary = "/home/dev/projects/repo";
const child = "/home/dev/.pi-worktrees/repo/.workers/1234";

describe("delegation prompt path rewriting", () => {
  it("replaces complete parent and primary path tokens with the isolated child path", () => {
    const text = `Repo: ${primary}\nWorktree: ${parent}\nSpec: ${parent}/odd/tasks/x.md`;
    expect(rewritePromptText(text, { fromPaths: [parent, primary], toPath: child })).toBe(
      `Repo: ${child}\nWorktree: ${child}\nSpec: ${child}/odd/tasks/x.md`,
    );
  });

  it("does not touch sibling paths sharing a prefix", () => {
    const text = `See ${parent}-other/file and ${parent}/x`;
    expect(rewritePromptText(text, { fromPaths: [parent], toPath: child })).toBe(
      `See ${parent}-other/file and ${child}/x`,
    );
  });

  it("rewrites only task, prompt and context, preserving other fields", () => {
    const entry = {
      agent: "worker",
      task: `in ${parent}`,
      context: `repo ${primary}`,
      prompt: `go ${parent}`,
      workspace_root: parent,
      label: parent,
      nested: { path: parent },
    };
    const out = rewriteLaunchPromptPaths(entry, { fromPaths: [parent, primary], toPath: child });
    expect(out.task).toBe(`in ${child}`);
    expect(out.context).toBe(`repo ${child}`);
    expect(out.prompt).toBe(`go ${child}`);
    expect(out.workspace_root).toBe(parent);
    expect(out.label).toBe(parent);
    expect(out.nested).toEqual({ path: parent });
    // The source entry is never mutated.
    expect(entry.task).toBe(`in ${parent}`);
  });

  it("normalizes trailing slashes and ignores invalid or self-prefix sources", () => {
    expect(
      rewriteSources({ fromPaths: [`${parent}/`, child, parent, "/", ""], toPath: `${child}/` }),
    ).toEqual([parent]);
    expect(rewritePromptText(`x ${parent}/y`, { fromPaths: [`${parent}/`], toPath: child })).toBe(
      `x ${child}/y`,
    );
    // A source that is a prefix of the target itself would corrupt the target path.
    expect(
      rewritePromptText(child, { fromPaths: ["/home/dev/.pi-worktrees/repo"], toPath: child }),
    ).toBe(child);
  });

  it("returns the same entry when nothing matches", () => {
    const entry = { agent: "worker", task: "implement", label: "T1" };
    expect(rewriteLaunchPromptPaths(entry, { fromPaths: [parent], toPath: child })).toBe(entry);
    expect(
      rewriteLaunchPromptPaths(
        { agent: "worker", task: `in ${parent}` },
        { fromPaths: [parent], toPath: parent },
      ),
    ).toEqual({ agent: "worker", task: `in ${parent}` });
  });
});

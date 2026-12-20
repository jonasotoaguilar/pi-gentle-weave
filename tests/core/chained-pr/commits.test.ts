import { describe, expect, it } from "vitest";
import { InvalidCommitsError, parseCommit, parseCommits } from "../../../lib/chained-pr/commits.ts";

describe("conventional commit parsing", () => {
  it("parses type, scope, breaking flag and description", () => {
    expect(parseCommit({ sha: "abc1234", subject: "feat(api): add thing" })).toEqual({
      sha: "abc1234",
      subject: "feat(api): add thing",
      type: "feat",
      scope: "api",
      breaking: false,
      description: "add thing",
      body: "",
    });
    expect(parseCommit({ sha: "def5678", subject: "fix!: crash on start" })).toEqual({
      sha: "def5678",
      subject: "fix!: crash on start",
      type: "fix",
      scope: null,
      breaking: true,
      description: "crash on start",
      body: "",
    });
    expect(parseCommit({ sha: "9999999", subject: "chore(deps.v2): bump lib" }).scope).toBe(
      "deps.v2",
    );
    expect(parseCommit({ sha: "8888888", subject: "revert: feat: add thing" }).type).toBe("revert");
  });

  it("rejects merge entries naming the commit", () => {
    expect(() => parseCommits([{ sha: "merge01", subject: "Merge branch 'feat/x'" }])).toThrow(
      InvalidCommitsError,
    );
    try {
      parseCommits([
        { sha: "ok00001", subject: "feat: fine" },
        { sha: "merge01", subject: "Merge branch 'feat/x' into main" },
        { sha: "merge02", subject: "feat: looks fine", parents: ["a", "b"] },
      ]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidCommitsError);
      const message = (error as Error).message;
      expect(message).toContain("merge01");
      expect(message).toContain("Merge branch 'feat/x' into main");
      expect(message).toContain("merge02");
      expect(message).toMatch(/merge/i);
    }
  });

  it("rejects malformed subjects listing every offender and no others", () => {
    try {
      parseCommits([
        { sha: "ok00001", subject: "feat: fine" },
        { sha: "bad0001", subject: "added stuff" },
        { sha: "bad0002", subject: "FeAt: wrong case" },
        { sha: "bad0003", subject: "feat:no space" },
        { sha: "bad0004", subject: "unknown: nope" },
        { sha: "bad0005", subject: "feat(Upper): nope" },
      ]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidCommitsError);
      const offenders = (error as InvalidCommitsError).offenders;
      expect(offenders.map((o) => o.sha)).toEqual([
        "bad0001",
        "bad0002",
        "bad0003",
        "bad0004",
        "bad0005",
      ]);
      const message = (error as Error).message;
      expect(message).toContain("bad0001");
      expect(message).toContain("added stuff");
      expect(message).toContain("bad0005");
      expect(message).not.toContain("ok00001");
    }
  });

  it("carries the commit body through parsing and defaults it to empty", () => {
    const body = "What and why:\nWhy.\n\nHow it was tested:\nTested.";
    expect(parseCommit({ sha: "abc1234", subject: "feat: add thing", body }).body).toBe(body);
    expect(parseCommits([{ sha: "a", subject: "feat: one", body: "b1" }])[0]?.body).toBe("b1");
    expect(parseCommits([{ sha: "a", subject: "feat: one" }])[0]?.body).toBe("");
  });

  it("parseCommit throws a concrete message for a single bad commit", () => {
    expect(() => parseCommit({ sha: "bad0001", subject: "nope" })).toThrow(/bad0001/);
    expect(() => parseCommit({ sha: "bad0001", subject: "nope" })).toThrow(/conventional/);
  });
});

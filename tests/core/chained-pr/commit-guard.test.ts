import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  commitGuardBlockReason,
  commitGuardViolations,
  prCreateTitleBlockReason,
} from "../../../lib/chained-pr/commit-guard.ts";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const VALID_MESSAGE =
  "feat(core): add the core\n\nWhat and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium";
const MISSING_HOW =
  "feat(core): add the core\n\nWhat and why:\nAdd the core module.\n\nRisk: medium";
const MISSING_WHAT =
  "feat(core): add the core\n\nHow it was tested:\nRan core tests.\n\nRisk: medium";
const SUBJECT_ONLY = "feat(core): add the core\n\nRisk: medium";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "commit-guard-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeMessageFile(relativePath: string, content: string): string {
  const full = join(dir, relativePath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return relativePath;
}

describe("commitGuardViolations message validation", () => {
  it("allows a commit whose -m message has both required sections", () => {
    expect(commitGuardViolations(`git commit -m ${shellQuote(VALID_MESSAGE)}`, dir)).toEqual([]);
  });

  it("blocks a message missing How it was tested and names the missing body section", () => {
    const violations = commitGuardViolations(`git commit -m ${shellQuote(MISSING_HOW)}`, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/body is missing the "How it was tested" body section/);
    expect(violations[0]).toMatch(/"What and why:" and "How it was tested:" body sections/);
    expect(violations[0]).not.toMatch(/every commit description must include/);
    expect(violations[0]).not.toMatch(/not a conventional subject/);
  });

  it("blocks a message missing What and why (sections-only case)", () => {
    const violations = commitGuardViolations(`git commit -m ${shellQuote(MISSING_WHAT)}`, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/body is missing the "What and why" body section/);
    expect(violations[0]).not.toMatch(/missing[^;]*"How it was tested" and/);
  });

  it("blocks a subject-only message naming both missing body sections", () => {
    const violations = commitGuardViolations(`git commit -m ${shellQuote(SUBJECT_ONLY)}`, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(
      /body is missing the "What and why" and "How it was tested" body sections/,
    );
  });

  it("blocks an empty -m message for its subject, missing sections and missing Risk trailer", () => {
    const violations = commitGuardViolations(`git commit -m ''`, dir);
    expect(violations).toHaveLength(3);
    const joined = violations.join("\n");
    expect(joined).toMatch(/not a conventional subject/);
    expect(joined).toMatch(/body is missing the "What and why" and "How it was tested"/);
    expect(joined).toMatch(/missing a Risk trailer/);
  });

  it("reports missing sections and missing Risk trailer together, not sequentially", () => {
    const message = "feat(core): add the core\n\nWhat and why:\nOnly the why.";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(message)}`, dir);
    expect(violations).toHaveLength(2);
    const joined = violations.join("\n");
    expect(joined).toMatch(/body is missing the "How it was tested" body section/);
    expect(joined).toMatch(/missing a Risk trailer/);
  });

  it("allows a message carrying the Risk trailer alongside both sections", () => {
    const message =
      "feat(core): add the core\n\nWhat and why:\nAdd it.\n\nHow it was tested:\nTests.\n\nRisk: none";
    expect(commitGuardViolations(`git commit -m ${shellQuote(message)}`, dir)).toEqual([]);
  });

  it("blocks a non-conventional subject (subject-only case) and orients the full subject format", () => {
    const message =
      "update things\n\nWhat and why:\nAdd the core.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium.";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(message)}`, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/not a conventional subject/);
    expect(violations[0]).toMatch(/type\(scope\): description or type: description/);
    expect(violations[0]).toMatch(/build, chore, ci, docs, feat, fix, perf, refactor, revert/);
    expect(violations[0]).toMatch(/a-z0-9\._-/);
    expect(violations[0]).toContain(
      "(scope) optional lowercase a-z0-9._- only (no commas or spaces)",
    );
    expect(violations[0]).toMatch(/! optional/);
    expect(violations[0]).toMatch(/subject description required after/);
    expect(violations[0]).toContain("feat(core): add export");
    expect(violations[0]).not.toMatch(/body is missing/);
  });

  it("rejects a comma in the scope with the precise scope wording", () => {
    const message =
      "fix(security,resilience): harden it\n\nWhat and why:\nHarden it.\n\nHow it was tested:\nRan tests.\n\nRisk: none";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(message)}`, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/not a conventional subject/);
    expect(violations[0]).toContain(
      "(scope) optional lowercase a-z0-9._- only (no commas or spaces)",
    );
  });

  it("aggregates subject, body sections and Risk violations in one block reason with the final format", () => {
    const message = "update things\n\nOnly prose.";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(message)}`, dir);
    expect(violations).toHaveLength(3);
    const reason = commitGuardBlockReason(`git commit -m ${shellQuote(message)}`, dir);
    expect(reason).not.toBeNull();
    const text = reason ?? "";
    expect(text.startsWith("Blocked by the commit guard:")).toBe(true);
    expect(text).toMatch(/not a conventional subject/);
    expect(text).toMatch(
      /body is missing the "What and why" and "How it was tested" body sections/,
    );
    expect(text).toMatch(/missing a Risk trailer/);
    // Format reference after the bullets, distinguishing subject description from body sections.
    const lines = text.split("\n");
    expect(lines[0]).toContain("Blocked by the commit guard");
    expect(lines.at(-1)).toMatch(/Final commit format:/);
    expect(lines.at(-1)).toMatch(/type\(scope\): description or type: description/);
    expect(lines.at(-1)).toMatch(/subject description required after/);
    expect(lines.at(-1)).toMatch(/body sections "What and why:" and "How it was tested:"/);
    expect(lines.at(-1)).toMatch(/trailing "Risk:" line/);
    expect(lines.at(-1)).toContain('"Risk: none"');
    expect(text.indexOf("body is missing")).toBeLessThan(text.indexOf("Final commit format:"));
  });

  it("joins repeated -m parts with blank lines like git does", () => {
    const command = [
      "git commit",
      `-m ${shellQuote("feat(core): add the core")}`,
      `-m ${shellQuote("What and why:\nAdd the core module.")}`,
      `-m ${shellQuote("How it was tested:\nRan core tests.")}`,
      `-m ${shellQuote("Risk: medium")}`,
    ].join(" ");
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it("joins repeated -m parts so a section split across parts still validates", () => {
    const command = `git commit -m ${shellQuote("feat(core): x")} -m ${shellQuote("What and why:\nWhy.")} -m ${shellQuote("How it was tested:\nTests.")} -m ${shellQuote("Risk: medium")}`;
    expect(commitGuardBlockReason(command, dir)).toBeNull();
  });

  it("returns a single block reason joining every violation", () => {
    const reason = commitGuardBlockReason(`git commit -m ${shellQuote(SUBJECT_ONLY)}`, dir);
    expect(reason).toContain("Blocked by the commit guard:");
    expect(reason).toContain("What and why");
    expect(reason).toContain("How it was tested");
    expect(reason).toContain("Final commit format:");
    expect(commitGuardBlockReason(`git commit -m ${shellQuote(VALID_MESSAGE)}`, dir)).toBeNull();
  });

  it("states in the same block reason how the message must be passed, not only after content violations are fixed", () => {
    const reason = commitGuardBlockReason(`git commit -m ${shellQuote(SUBJECT_ONLY)}`, dir);
    expect(reason).toMatch(/pass the message with -m, -F <path>, or -F -/);
    expect(reason).toContain("<<'EOF'");
  });

  it("allows a quoted-heredoc -F - commit message and validates its content", () => {
    const command = [
      "git commit -F - <<'EOF'",
      "feat(core): add the core",
      "",
      "What and why:",
      "Add the core module.",
      "",
      "How it was tested:",
      "Ran core tests.",
      "",
      "Risk: medium",
      "EOF",
    ].join("\n");
    expect(commitGuardViolations(command, dir)).toEqual([]);
    const missing = command.replace("Ran core tests.", "");
    expect(commitGuardViolations(missing, dir).join("\n")).toMatch(/How it was tested/);
  });

  it("blocks -F - without a readable heredoc body", () => {
    const violations = commitGuardViolations("git commit -F -", dir);
    expect(violations.join("\n")).toMatch(/-F - reads the commit message from stdin/);
  });

  it("reads the heredoc on descriptor 0 when another descriptor also has one", () => {
    const command = [
      "git commit -F - <<'REAL' 3<<'OTHER'",
      "feat(core): only a subject",
      "REAL",
      VALID_MESSAGE,
      "OTHER",
    ].join("\n");
    expect(commitGuardViolations(command, dir).join("\n")).toMatch(/What and why/);
  });

  it("rejects an unquoted heredoc the shell could expand", () => {
    const command = [
      "git commit -F - <<EOF",
      "feat(core): add the core",
      "",
      "What and why:",
      "$WHY",
      "",
      "How it was tested:",
      "Ran core tests.",
      "",
      "Risk: none",
      "EOF",
    ].join("\n");
    expect(commitGuardViolations(command, dir).join("\n")).toMatch(/unquoted heredoc/);
  });

  it("allows an unquoted heredoc with nothing for the shell to expand", () => {
    const command = [
      "git commit -F - <<EOF",
      "feat(core): add the core",
      "",
      "What and why:",
      "Add the core module.",
      "",
      "How it was tested:",
      "Ran core tests.",
      "",
      "Risk: none",
      "EOF",
    ].join("\n");
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it("rejects -F - when a later input redirection replaces the heredoc on stdin", () => {
    const command = [
      "git commit -F - <<'EOF' < msg.txt",
      "feat(core): add the core",
      "",
      "What and why:",
      "Add the core module.",
      "",
      "How it was tested:",
      "Ran core tests.",
      "",
      "Risk: none",
      "EOF",
    ].join("\n");
    expect(commitGuardViolations(command, dir).join("\n")).toMatch(
      /-F - reads the commit message from stdin/,
    );
  });

  it("treats a quoted numeric pathspec as an argument, not a heredoc descriptor", () => {
    const command = ["git commit -F - -- '3'<<'MSG'", VALID_MESSAGE, "MSG"].join("\n");
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it("treats an escaped numeric pathspec as an argument, not a descriptor", () => {
    const command = ["git commit -F - -- \\3<<'MSG'", VALID_MESSAGE, "MSG"].join("\n");
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it("preserves stdin when a continued redirect targets descriptor 3", () => {
    const command = ["git commit -F - 0<<'MSG' 3\\", "< /dev/null", VALID_MESSAGE, "MSG"].join(
      "\n",
    );
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it.each(["0", '"3"', "\\3"])("rejects a continued redirect that replaces stdin: %s", (prefix) => {
    const command = [
      "git commit -F - 0<<'MSG' " + prefix + "\\",
      "< /dev/null",
      VALID_MESSAGE,
      "MSG",
    ].join("\n");
    expect(commitGuardViolations(command, dir).join("\n")).toContain(
      "-F - reads the commit message from stdin without a heredoc the guard can read",
    );
  });

  it("blocks prose hard-wrapped across lines in a description section", () => {
    const wrapped = [
      "feat(core): add the core",
      "",
      "What and why:",
      "Add the core module and keep the wrapper",
      "narrow like a commit body.",
      "",
      "How it was tested:",
      "Ran core tests.",
      "",
      "Risk: none",
    ].join("\n");
    const violations = commitGuardViolations(`git commit -m ${shellQuote(wrapped)}`, dir);
    expect(violations.join("\n")).toMatch(/hard-wrap prose across lines/);
  });

  it("states the blank-line trailer-block rule for Risk in the violation and in the final format", () => {
    const reason =
      commitGuardBlockReason(
        `git commit -m ${shellQuote("feat(core): x\n\nWhat and why:\nAdd.\n\nHow it was tested:\nTests.\nRisk: none")}`,
        dir,
      ) ?? "";
    expect(reason).toContain("missing a Risk trailer");
    expect(reason).toMatch(/preceded by a blank line/);
    const formatLine = reason.split("\n").at(-1) ?? "";
    expect(formatLine).toMatch(/preceded by a blank line/);
  });

  it("states that each body section needs non-empty content, not just the headings", () => {
    const msg = "feat(core): x\n\nWhat and why:\n\nHow it was tested:\n\nRisk: none";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(msg)}`, dir);
    expect(violations.join("\n")).toMatch(/non-empty content/);
  });
});

describe("commitGuardViolations -m/-F flag forms", () => {
  it("supports -m<msg> attached", () => {
    expect(commitGuardViolations(`git commit -m${shellQuote(VALID_MESSAGE)}`, dir)).toEqual([]);
  });

  it("supports -m=<msg>", () => {
    expect(commitGuardViolations(`git commit -m=${shellQuote(VALID_MESSAGE)}`, dir)).toEqual([]);
  });

  it("supports --message <msg> and --message=<msg>", () => {
    expect(commitGuardViolations(`git commit --message ${shellQuote(VALID_MESSAGE)}`, dir)).toEqual(
      [],
    );
    expect(commitGuardViolations(`git commit --message=${shellQuote(VALID_MESSAGE)}`, dir)).toEqual(
      [],
    );
  });

  it("supports combined short flags -am <msg> and -am<msg>", () => {
    expect(
      commitGuardViolations(`git add -A && git commit -am ${shellQuote(VALID_MESSAGE)}`, dir),
    ).toEqual([]);
    expect(commitGuardViolations(`git commit -am${shellQuote(VALID_MESSAGE)}`, dir)).toEqual([]);
  });

  it("supports -F <path> with a valid message file", () => {
    writeMessageFile("msg.txt", VALID_MESSAGE);
    expect(commitGuardViolations("git commit -F msg.txt", dir)).toEqual([]);
  });

  it("accepts an absolute -F file under a fresh temp dir with a valid message", () => {
    const fresh = mkdtempSync(join(tmpdir(), "commit-guard-abs-"));
    try {
      const absPath = join(fresh, "msg1.txt");
      writeFileSync(absPath, VALID_MESSAGE, "utf8");
      const command = `git commit -F ${shellQuote(absPath)}`;
      expect(commitGuardViolations(command, dir)).toEqual([]);
      expect(commitGuardBlockReason(command, dir)).toBeNull();
      // An invalid message in a readable absolute file is still validated.
      writeFileSync(absPath, SUBJECT_ONLY, "utf8");
      const violations = commitGuardViolations(command, dir);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatch(/missing the "What and why" and "How it was tested"/);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("reports ENOENT for an unreadable absolute -F path, staying fail-closed", () => {
    const absPath = join(dir, "does-not-exist.txt");
    const command = `git commit -F ${shellQuote(absPath)}`;
    const violations = commitGuardViolations(command, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(absPath);
    expect(violations[0]).toMatch(/cannot read commit message file/);
    expect(violations[0]).toMatch(/resolved to/);
    expect(violations[0]).toContain("ENOENT");
    expect(violations[0]).toMatch(/-m/);
    expect(commitGuardBlockReason(command, dir)).not.toBeNull();
  });

  it("supports --file=<path> and validates the file content", () => {
    writeMessageFile("msg.txt", MISSING_HOW);
    const violations = commitGuardViolations("git commit --file=msg.txt", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/missing the "How it was tested"/);
  });

  it("blocks an unreadable -F file naming the path as given and the OS error", () => {
    const violations = commitGuardViolations("git commit -F missing-message.txt", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/missing-message\.txt/);
    expect(violations[0]).toMatch(/cannot read|could not read|unreadable/i);
    expect(violations[0]).toContain("ENOENT");
    expect(violations[0]).toMatch(/resolved to/);
  });

  it("blocks -F - (stdin) because the message cannot be verified", () => {
    const violations = commitGuardViolations("git commit -F -", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/stdin|-F -/);
  });

  it("blocks -F with no value instead of crashing", () => {
    const violations = commitGuardViolations("git commit -F", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/-F/);
  });
});

describe("commitGuardViolations git global options and cwd", () => {
  it("resolves a relative -F against the git -C directory", () => {
    writeMessageFile("sub/msg.txt", VALID_MESSAGE);
    expect(commitGuardViolations("git -C sub commit -F msg.txt", dir)).toEqual([]);
  });

  it("does not fall back to the session cwd for a relative -F under git -C", () => {
    // A valid file in the session cwd must not mask an invalid one under -C.
    writeMessageFile("msg.txt", VALID_MESSAGE);
    writeMessageFile("sub/msg.txt", SUBJECT_ONLY);
    const violations = commitGuardViolations("git -C sub commit -F msg.txt", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/missing the "What and why" and "How it was tested"/);
  });

  it("honours git -c key=val before the commit subcommand", () => {
    const command = `git -c user.name=Test -c commit.gpgsign=false commit -m ${shellQuote(VALID_MESSAGE)}`;
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it("supports the attached -C<dir> form", () => {
    writeMessageFile("sub/msg.txt", VALID_MESSAGE);
    expect(commitGuardViolations("git -Csub commit -F msg.txt", dir)).toEqual([]);
  });
});

describe("commitGuardViolations editor / amend handling", () => {
  it("blocks a bare git commit (editor with no determinable message)", () => {
    const violations = commitGuardViolations("git commit", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/-m/);
    expect(violations[0]).toMatch(/What and why/);
    expect(violations[0]).toMatch(/How it was tested/);
  });

  it("blocks --no-edit without --amend and without a message", () => {
    const violations = commitGuardViolations("git commit --no-edit", dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/-m/);
  });

  it("blocks --amend without --no-edit (editor)", () => {
    const violations = commitGuardViolations("git commit --amend", dir);
    expect(violations).toHaveLength(1);
  });

  it("validates the reused HEAD message on --amend --no-edit", () => {
    const gitIn = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    gitIn("init", "-q");
    gitIn("config", "user.email", "test@example.com");
    gitIn("config", "user.name", "Test");
    gitIn("commit", "--allow-empty", "-q", "-m", "feat: legacy");
    const rejected = commitGuardViolations("git commit --amend --no-edit", dir);
    const joined = rejected.join("\n");
    expect(joined).toMatch(/missing the "What and why" and "How it was tested"/);
    expect(joined).toMatch(/missing a Risk trailer/);
    gitIn(
      "commit",
      "--amend",
      "--allow-empty",
      "-q",
      "-m",
      "feat: valid\n\nWhat and why:\nWhy.\n\nHow it was tested:\nTests.\n\nRisk: medium",
    );
    expect(commitGuardViolations("git commit --amend --no-edit", dir)).toEqual([]);
    expect(commitGuardViolations("git commit --no-edit --amend -q", dir)).toEqual([]);
  });

  it("validates a new message supplied together with --amend --no-edit", () => {
    const violations = commitGuardViolations(
      `git commit --amend --no-edit -m ${shellQuote(SUBJECT_ONLY)}`,
      dir,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/missing/);
  });
});

describe("commitGuardViolations shell parsing", () => {
  it("ignores non-commit git subcommands", () => {
    expect(commitGuardViolations("git status --short", dir)).toEqual([]);
    expect(commitGuardViolations("git log -1 --format=%s", dir)).toEqual([]);
    expect(commitGuardViolations("git push origin main", dir)).toEqual([]);
  });

  it("ignores git commit text inside quotes and other commands' arguments", () => {
    expect(commitGuardViolations(`echo ${shellQuote("git commit -m bad")}`, dir)).toEqual([]);
    expect(commitGuardViolations(`echo "git commit -m bad"`, dir)).toEqual([]);
    expect(commitGuardViolations(`printf '%s' ${shellQuote("git commit")}`, dir)).toEqual([]);
  });

  it("does not split on separators inside quoted strings", () => {
    const command = `echo ${shellQuote("a; git commit -m bad && git commit")}`;
    expect(commitGuardViolations(command, dir)).toEqual([]);
  });

  it("finds commits after &&, ||, ;, | and newlines", () => {
    const bad = `git commit -m ${shellQuote(SUBJECT_ONLY)}`;
    expect(commitGuardViolations(`git add -A && ${bad}`, dir)).toHaveLength(1);
    expect(commitGuardViolations(`false || ${bad}`, dir)).toHaveLength(1);
    expect(commitGuardViolations(`echo start; ${bad}`, dir)).toHaveLength(1);
    expect(commitGuardViolations(`${bad} | cat`, dir)).toHaveLength(1);
    expect(commitGuardViolations(`echo start\n${bad}`, dir)).toHaveLength(1);
  });

  it("mentions every commit invocation when several commits share one command", () => {
    const good = `git commit -m ${shellQuote(VALID_MESSAGE)}`;
    const bad = `git commit -m ${shellQuote(SUBJECT_ONLY)}`;
    const oneBad = commitGuardViolations(`${good} && ${bad} && ${good}`, dir);
    expect(oneBad).toHaveLength(1);
    expect(oneBad[0]).toMatch(/#2|invocation 2|second/i);

    const twoBad = commitGuardViolations(`${bad}; ${bad}`, dir);
    expect(twoBad).toHaveLength(2);
    expect(twoBad[0]).toMatch(/#1|invocation 1|first/i);
    expect(twoBad[1]).toMatch(/#2|invocation 2|second/i);
  });

  it("guards commits inside nested bash -c and eval invocations", () => {
    const bad = `git commit -m ${shellQuote(SUBJECT_ONLY)}`;
    const nested = commitGuardViolations(`bash -c ${shellQuote(bad)}`, dir);
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatch(/missing the "What and why" and "How it was tested"/);
    expect(commitGuardViolations(`bash -c ${shellQuote("echo hi")}`, dir)).toEqual([]);
    expect(commitGuardViolations(`eval ${shellQuote(bad)}`, dir)).toHaveLength(1);
  });

  it("never throws on malformed input", () => {
    expect(commitGuardViolations("", dir)).toEqual([]);
    expect(commitGuardViolations("git commit -m 'unterminated", dir).length).toBeGreaterThan(0);
    expect(commitGuardViolations(";;; && ||", dir)).toEqual([]);
    expect(commitGuardViolations(undefined as never, dir)).toEqual([]);
    expect(commitGuardBlockReason("git commit -m", dir)).toBeTruthy();
  });
});

describe("commitGuardViolations Risk trailer", () => {
  it("accepts native git commit --trailer 'Risk: medium' without putting Risk in -m", () => {
    const msg = "feat(core): add the core\n\nWhat and why:\nAdd.\n\nHow it was tested:\nTests.";
    const command = `git commit -m ${shellQuote(msg)} --trailer ${shellQuote("Risk: medium")}`;
    expect(commitGuardViolations(command, dir)).toEqual([]);
    expect(
      commitGuardViolations(`git commit -m ${shellQuote(msg)} --trailer=Risk:none`, dir),
    ).toEqual([]);
  });

  it("blocks a trailing prose paragraph with a Risk-like line (not a git trailer block)", () => {
    const msg =
      "feat(core): add the core\n\nWhat and why:\nAdd.\n\nHow it was tested:\nTests.\n\nNote about risk: none here";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(msg)}`, dir);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/missing a Risk trailer/);
  });

  it("reports missing description sections and missing Risk trailer together with --trailer absent", () => {
    const msg = "feat(core): add the core\n\nOnly prose.";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(msg)}`, dir);
    expect(violations).toHaveLength(2);
    expect(violations.join("\n")).toMatch(/missing the "What and why" and "How it was tested"/);
    expect(violations.join("\n")).toMatch(/missing a Risk trailer/);
  });
});

describe("bash guards S3/S8: timed gh pr create", () => {
  it("requires a conventional PR title inside a timed shell branch", () => {
    const reason = prCreateTitleBlockReason("if true; then time -p gh pr create --fill; fi", dir);
    expect(reason).toContain("missing a conventional title via --title/-t");
    expect(reason).toContain("Title format:");
  });

  it("requires a conventional PR title for a directly timed gh pr create", () => {
    const reason = prCreateTitleBlockReason("time -p gh pr create --fill", dir);
    expect(reason).toContain("missing a conventional title via --title/-t");
    expect(reason).toContain("Title format:");
  });

  it("allows a timed gh pr create carrying a conventional title", () => {
    expect(prCreateTitleBlockReason("time -p gh pr create --title 'feat: ok'", dir)).toBeNull();
  });
});

describe("bash guards S10: multi-arg eval join and --help values", () => {
  it('blocks eval "gh pr create" --fill as a missing conventional title', () => {
    const reason = prCreateTitleBlockReason('eval "gh pr create" --fill', dir);
    expect(reason).not.toBeNull();
    expect(reason).toMatch(/missing a conventional title/);
  });

  it("allows eval gh pr create with a nested-quoted conventional title", () => {
    expect(
      prCreateTitleBlockReason(`eval gh pr create --title '"fix(ui)!: valid title"'`, dir),
    ).toBeNull();
  });

  it('blocks eval "git commit" -m bad as a non-conventional subject', () => {
    const violations = commitGuardViolations('eval "git commit" -m bad', dir);
    expect(violations.join("\n")).toMatch(/not a conventional subject/);
  });

  it("validates gh pr create after Bash eval's option terminator", () => {
    const reason = prCreateTitleBlockReason('eval -- "gh pr create --fill"', dir);
    expect(reason).toContain("missing a conventional title via --title/-t");
    expect(reason).toContain("Title format:");
    expect(
      prCreateTitleBlockReason(`eval -- "gh pr create --title 'feat: valid'"`, dir),
    ).toBeNull();
  });

  it("blocks git commit after Bash eval's option terminator", () => {
    const violations = commitGuardViolations('eval -- "git commit -m bad"', dir);
    expect(violations.join("\n")).toContain("not a conventional subject");
  });

  it("treats only plain --help, --help=true and -h as help, not --help=false", () => {
    const blocked = prCreateTitleBlockReason("gh pr create --fill --help=false", dir);
    expect(blocked).not.toBeNull();
    expect(blocked).toMatch(/missing a conventional title/);
    expect(prCreateTitleBlockReason("gh pr create --help", dir)).toBeNull();
    expect(prCreateTitleBlockReason("gh pr create --help=true", dir)).toBeNull();
    expect(prCreateTitleBlockReason("gh pr create -h", dir)).toBeNull();
  });
});

describe("commitGuardViolations trailer boundary S7/S12", () => {
  it("does not let a Risk trailer fill an empty How it was tested section", () => {
    const message =
      "feat(api): correct response\n\nWhat and why:\nNeeded.\n\nHow it was tested:\n\nRisk: medium";
    const violations = commitGuardViolations(`git commit -m ${shellQuote(message)}`, dir);
    expect(violations.join("\n")).toMatch(/missing the "How it was tested"/);
    expect(violations.join("\n")).not.toMatch(/missing a Risk trailer/);
  });
});

import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bashPathMentions, bashWriteTargets } from "../../lib/bash-writes.ts";

const writeTargets = (command: string, cwd = "/repo"): string[] => bashWriteTargets(command, cwd);

describe("bash write analysis: output redirections and chains", () => {
  it("detects redirects anywhere and lets the guard decide the protected scope", () => {
    expect(writeTargets("echo x > README.md")).toEqual(["/repo/README.md"]);
    expect(writeTargets("echo x >> src/a.ts")).toEqual(["/repo/src/a.ts"]);
    expect(writeTargets("cat <<'EOF' > README.md\nhello\nEOF")).toEqual(["/repo/README.md"]);
    expect(writeTargets("printf x | tee README.md")).toEqual(["/repo/README.md"]);
    expect(writeTargets("echo x > /tmp/notes.md")).toEqual(["/tmp/notes.md"]);
    expect(writeTargets("echo x > /dev/null")).toEqual([]);
    expect(writeTargets("echo x 1>out.txt 2>/dev/null")).toEqual(["/repo/out.txt"]);
    expect(writeTargets("echo x &> out.txt")).toEqual(["/repo/out.txt"]);
    expect(writeTargets("echo x >& out.txt")).toEqual(["/repo/out.txt"]);
    expect(writeTargets('echo x > "my file.txt"')).toEqual(["/repo/my file.txt"]);
  });

  it("does not mistake quoted text, heredoc bodies, comments or fd duplication for writes", () => {
    expect(writeTargets('echo "> README.md"')).toEqual([]);
    expect(writeTargets("sed 's/a/>b/' README.md")).toEqual([]);
    expect(writeTargets("cat <<'EOF'\n> README.md\nEOF")).toEqual([]);
    expect(writeTargets("ls # > README.md")).toEqual([]);
    expect(writeTargets("echo hi >&2")).toEqual([]);
    expect(writeTargets("echo hi 1>&2")).toEqual([]);
    expect(writeTargets("echo hi 2>&1")).toEqual([]);
  });

  it("follows chains, group commands and command substitutions", () => {
    expect(writeTargets("ls -la; echo x > README.md")).toEqual(["/repo/README.md"]);
    expect(writeTargets("git status && echo x > README.md")).toEqual(["/repo/README.md"]);
    expect(writeTargets("cat README.md | grep x || touch notes.txt")).toEqual(["/repo/notes.txt"]);
    expect(writeTargets("false || (echo x > README.md)")).toEqual(["/repo/README.md"]);
    expect(writeTargets("{ echo x > README.md; }")).toEqual(["/repo/README.md"]);
    expect(writeTargets("echo $(touch README.md)")).toEqual(["/repo/README.md"]);
    expect(writeTargets("ls `rm -f README.md`")).toEqual(["/repo/README.md"]);
  });

  it("tracks cd across segments and keeps subshell cwd changes local", () => {
    expect(writeTargets("cd /tmp && echo x > notes.md")).toEqual(["/tmp/notes.md"]);
    expect(writeTargets("cd /repo && echo x > notes.md", "/tmp")).toEqual(["/repo/notes.md"]);
    expect(writeTargets("(cd /tmp && echo x > notes.md)")).toEqual(["/tmp/notes.md"]);
    expect(writeTargets("cd /tmp; cd /repo; echo x > a.txt")).toEqual(["/repo/a.txt"]);
    expect(writeTargets('cd "$UNKNOWN" && echo x > a.txt')).toEqual([]);
  });

  it("resolves simple shell variable expansions and skips unresolved ones", () => {
    expect(writeTargets('f=README.md; echo x > "$f"')).toEqual(["/repo/README.md"]);
    expect(writeTargets("f=README.md; echo x > $f")).toEqual(["/repo/README.md"]);
    expect(writeTargets('dir=/tmp; echo x > "$dir/a.txt"')).toEqual(["/tmp/a.txt"]);
    expect(writeTargets('echo x > "$UNKNOWN/file"')).toEqual([]);
  });
});

describe("bash write analysis: file-writing commands", () => {
  it("detects removals, creations and metadata writers", () => {
    expect(writeTargets("rm README.md")).toEqual(["/repo/README.md"]);
    expect(writeTargets("rm -rf /tmp/x")).toEqual(["/tmp/x"]);
    expect(writeTargets("touch new.txt")).toEqual(["/repo/new.txt"]);
    expect(writeTargets("mkdir -p dir/sub")).toEqual(["/repo/dir/sub"]);
    expect(writeTargets("truncate -s 0 file.txt")).toEqual(["/repo/file.txt"]);
    expect(writeTargets("ln -s a link")).toEqual(["/repo/link"]);
    expect(writeTargets("chmod +x script.sh")).toEqual(["/repo/script.sh"]);
    expect(writeTargets("dd if=/dev/zero of=file bs=1 count=1")).toEqual(["/repo/file"]);
  });

  it("detects copy, move, tee, sort -o and patch destinations", () => {
    expect(writeTargets("cp /tmp/x README.md")).toEqual(["/repo/README.md"]);
    expect(writeTargets("cp README.md /tmp/x")).toEqual(["/tmp/x"]);
    expect(writeTargets("cp -t /repo/src /tmp/a")).toEqual(["/repo/src"]);
    expect(writeTargets("mv README.md /tmp/x")).toEqual(["/repo/README.md", "/tmp/x"]);
    expect(writeTargets("mv /tmp/x README.md")).toEqual(["/tmp/x", "/repo/README.md"]);
    expect(writeTargets("mv -t /repo/src /tmp/a")).toEqual(["/repo/src", "/tmp/a"]);
    expect(writeTargets("mv --target-directory=/repo/src /tmp/a")).toEqual(["/repo/src", "/tmp/a"]);
    expect(writeTargets("mv --target-directory /repo/src /tmp/a")).toEqual(["/repo/src", "/tmp/a"]);
    expect(writeTargets("ln -t /repo/src /tmp/a")).toEqual(["/repo/src"]);
    expect(writeTargets("ln --target-directory=/repo/src /tmp/a")).toEqual(["/repo/src"]);
    expect(writeTargets("tee a.txt b.txt")).toEqual(["/repo/a.txt", "/repo/b.txt"]);
    expect(writeTargets("sort -o out.txt in.txt")).toEqual(["/repo/out.txt"]);
    expect(writeTargets("patch -p1 < /tmp/x.patch")).toEqual(["/repo"]);
    expect(writeTargets("patch --dry-run -p1 < /tmp/x.patch")).toEqual([]);
  });

  it("detects in-place editors and leaves plain reads alone", () => {
    expect(writeTargets("sed -i 's/a/b/' file.txt")).toEqual(["/repo/file.txt"]);
    expect(writeTargets("sed -i.bak -e 's/a/b/' file.txt")).toEqual(["/repo/file.txt"]);
    expect(writeTargets("sed 's/a/b/' file.txt")).toEqual([]);
    expect(writeTargets("perl -pi -e 's/a/b/' file.txt")).toEqual(["/repo/file.txt"]);
    expect(writeTargets("perl -e 'print 1'")).toEqual([]);
    expect(writeTargets("awk -i inplace '{print}' file.txt")).toEqual(["/repo/file.txt"]);
    expect(writeTargets("awk '{print}' file.txt")).toEqual([]);
  });
});

describe("bash write analysis: mutating git commands", () => {
  it("flags git commands that write the working tree, index or main branch", () => {
    for (const command of [
      "git add file.txt",
      'git commit -m "x"',
      "git merge feature",
      "git pull",
      "git rebase -i HEAD~2",
      "git reset --hard",
      "git restore file.txt",
      "git clean -fd",
      "git stash pop",
      "git rm file.txt",
      "git mv a b",
      "git cherry-pick abc",
      "git apply patch.diff",
      "git am patch",
      "git checkout -- README.md",
    ]) {
      expect(writeTargets(command), command).toEqual(["/repo"]);
    }
    expect(writeTargets("git -C /srv/other commit -m x")).toEqual(["/srv/other"]);
  });

  it("allows read-only git commands and switching away from main", () => {
    for (const command of [
      "git status",
      "git diff",
      "git log --oneline",
      "git show HEAD",
      "git branch",
      "git branch new-branch",
      "git fetch --prune",
      "git remote -v",
      "git rev-parse HEAD",
      "git ls-files",
      "git checkout -b feature/x",
      "git switch -c feature/x",
      "git stash list",
      "git push",
      "gh pr merge 40",
    ]) {
      expect(writeTargets(command), command).toEqual([]);
    }
  });

  it("blocks restoring a tracked path with checkout when the path exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "bash-writes-git-"));
    try {
      await mkdir(join(root, ".git"));
      await writeFile(join(root, "README.md"), "hi\n");
      expect(bashWriteTargets("git checkout README.md", root)).toEqual([root]);
      expect(bashWriteTargets("git checkout feature/x", root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("bash write analysis: wrappers, nested shells and inline interpreters", () => {
  it("unwraps shell runners and analyzes sh -c / eval strings", () => {
    expect(writeTargets("sh -c 'echo x > README.md'")).toEqual(["/repo/README.md"]);
    expect(writeTargets('bash -lc "touch a.txt"')).toEqual(["/repo/a.txt"]);
    expect(writeTargets("dash -c 'rm file.txt'")).toEqual(["/repo/file.txt"]);
    expect(writeTargets("eval 'echo x > README.md'")).toEqual(["/repo/README.md"]);
    expect(writeTargets("env FOO=1 sh -c 'touch a.txt'")).toEqual(["/repo/a.txt"]);
    expect(writeTargets("timeout 5 touch a.txt")).toEqual(["/repo/a.txt"]);
    expect(writeTargets("command rm a.txt")).toEqual(["/repo/a.txt"]);
    expect(writeTargets("command -p touch a.txt")).toEqual(["/repo/a.txt"]);
    expect(writeTargets("command -v touch git")).toEqual([]);
    expect(writeTargets("command -V touch")).toEqual([]);
    expect(writeTargets("bash -n <<'SCRIPT'\nprintf x > tracked.ts\nSCRIPT")).toEqual([]);
    expect(writeTargets("sh -n -c 'echo x > README.md'")).toEqual([]);
    expect(writeTargets("bash -o noexec -c 'printf x > tracked.ts'")).toEqual([]);
    expect(writeTargets("bash --noexec -c 'printf x > tracked.ts'")).toEqual([]);
    expect(writeTargets("bash -O extglob -o noexec -c 'printf x > tracked.ts'")).toEqual([]);
  });

  it("detects literal file writes in inline Python, including heredocs", () => {
    const script = [
      "python3 - <<'PY'",
      "from pathlib import Path",
      'p = Path("lib/tui/view.ts")',
      "s = p.read_text()",
      "p.write_text(s)",
      "PY",
    ].join("\n");
    expect(writeTargets(script)).toEqual(["/repo/lib/tui/view.ts"]);
    expect(
      writeTargets(`python3 -c 'from pathlib import Path; Path("README.md").write_text("x")'`),
    ).toEqual(["/repo/README.md"]);
    expect(writeTargets(`python3 -c 'open("README.md", "w").write("x")'`)).toEqual([
      "/repo/README.md",
    ]);
    expect(writeTargets(`python3 -c 'import shutil; shutil.rmtree("src")'`)).toEqual(["/repo/src"]);
    expect(writeTargets(`python3 -c 'print(open("README.md").read())'`)).toEqual([]);
    expect(
      writeTargets(`python3 -c 'from pathlib import Path; Path("/tmp/x").write_text("x")'`),
    ).toEqual(["/tmp/x"]);
    expect(writeTargets("python3 script.py")).toEqual([]);
    expect(writeTargets(`python3 -c '# open("README.md","w")'`)).toEqual([]);
    expect(writeTargets(`python3 -c 'print("open(\\"README.md\\",\\"w\\")")'`)).toEqual([]);
  });

  it("detects literal file writes in inline Node and leaves reads and scripts alone", () => {
    expect(writeTargets(`node -e 'require("fs").writeFileSync("README.md", "x")'`)).toEqual([
      "/repo/README.md",
    ]);
    expect(writeTargets(`node -e 'const fs=require("fs"); fs.unlinkSync("a.txt")'`)).toEqual([
      "/repo/a.txt",
    ]);
    expect(
      writeTargets(`node -e 'console.log(require("fs").readFileSync("README.md","utf8"))'`),
    ).toEqual([]);
    expect(
      writeTargets(`node -e 'const fs=require("fs"); fs.writeFileSync("/tmp/x","y")'`),
    ).toEqual(["/tmp/x"]);
    expect(writeTargets("node script.js")).toEqual([]);
  });

  it("does not block unknown plugins, CLIs or downloads", () => {
    for (const command of [
      "npm install",
      "npm test",
      "npx some-plugin --fix",
      "curl -o file.tgz https://example.com/file.tgz",
      "python3 plugin_cli.py --write-something",
      "some-unknown-cli --output=README.md",
    ]) {
      expect(writeTargets(command), command).toEqual([]);
    }
  });
});

describe("bash path mentions", () => {
  it("collects a literal path named by cat", async () => {
    const root = await mkdtemp(join(tmpdir(), "bash-mentions-cat-"));
    try {
      const real = realpathSync(root);
      const skillPath = join(real, "skills", "demo", "SKILL.md");
      await mkdir(join(root, "skills", "demo"), { recursive: true });
      await writeFile(skillPath, "# demo\n");
      expect(bashPathMentions(`cat ${skillPath}`, real)).toContain(skillPath);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tracks cd when collecting a relative path named by sed", async () => {
    const root = await mkdtemp(join(tmpdir(), "bash-mentions-cd-"));
    try {
      const real = realpathSync(root);
      const dir = join(real, "dir");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), "# demo\n");
      expect(bashPathMentions(`cd ${dir} && sed -n 1p ./SKILL.md`, real)).toContain(
        join(dir, "SKILL.md"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("collects an input redirect target", async () => {
    const root = await mkdtemp(join(tmpdir(), "bash-mentions-redir-"));
    try {
      const real = realpathSync(root);
      const skillPath = join(real, "SKILL.md");
      await writeFile(skillPath, "# demo\n");
      expect(bashPathMentions(`cat < ${skillPath}`, real)).toContain(skillPath);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("collects a literal path read by inline python", async () => {
    const root = await mkdtemp(join(tmpdir(), "bash-mentions-python-"));
    try {
      const real = realpathSync(root);
      const skillPath = join(real, "SKILL.md");
      await writeFile(skillPath, "# demo\n");
      expect(bashPathMentions(`python3 -c "print(open('${skillPath}').read())"`, real)).toContain(
        skillPath,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not collect a dynamic word", async () => {
    const root = await mkdtemp(join(tmpdir(), "bash-mentions-dynamic-"));
    try {
      const real = realpathSync(root);
      const mentions = bashPathMentions("cat $UNKNOWN/file", real);
      expect(mentions).not.toContain(join(real, "file"));
      expect(mentions.some((mention) => mention.endsWith("/file"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns an empty list for an empty command", () => {
    expect(bashPathMentions("")).toEqual([]);
  });
});

describe("bash write analysis: stays cheap for the tool hook", () => {
  it("analyzes read and write commands within a small budget per call", () => {
    const samples = [
      "echo x > README.md",
      "git status && echo x > README.md",
      "python3 - <<'PY'\nfrom pathlib import Path\np = Path(\"lib/tui/view.ts\")\np.write_text(p.read_text())\nPY",
      "npm test",
      "cat README.md | grep foo | head -20",
      'sed -i "s/a/b/" file.txt',
      "ls; cat a; echo b; git diff; touch x; rm y",
    ];
    for (const sample of samples) bashWriteTargets(sample, "/repo");
    const rounds = 200;
    const started = performance.now();
    for (let round = 0; round < rounds; round += 1) {
      for (const sample of samples) bashWriteTargets(sample, "/repo");
    }
    const elapsedMs = performance.now() - started;
    // Typical local run is a few dozen milliseconds for all samples; this catches
    // pathologically slow analysis without flaking on loaded CI machines.
    expect(elapsedMs).toBeLessThan(1500);
  });
});

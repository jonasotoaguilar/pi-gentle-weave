import { chmod, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendMarkedLocalExclude,
  readLocalExcludeContent,
} from "../../../lib/git/local-exclude.ts";
import { commitAll, makeRepo, type TestRepo, writeFileAt } from "./helpers.ts";

let fixture: TestRepo;

beforeEach(async () => {
  fixture = await makeRepo();
  await commitAll(fixture.repo, "base");
});

afterEach(async () => {
  await rm(fixture.root, { recursive: true, force: true });
});

describe("marked local exclude writes", () => {
  it("keeps both rules from concurrent appends", async () => {
    await Promise.all([
      appendMarkedLocalExclude(fixture.repo, "# pi-workspaces: a", "a-dir/"),
      appendMarkedLocalExclude(fixture.repo, "# pi-workspaces: b", "b-dir/"),
    ]);

    const content = await readFile(join(fixture.repo, ".git", "info", "exclude"), "utf8");
    expect(content).toContain("# pi-workspaces: a\na-dir/\n");
    expect(content).toContain("# pi-workspaces: b\nb-dir/\n");
  });

  it("preserves the mode of an existing exclude file", async () => {
    const infoDir = join(fixture.repo, ".git", "info");
    const excludePath = join(infoDir, "exclude");
    await writeFileAt(fixture.repo, ".git/info/exclude", "hand-written/\n");
    await chmod(excludePath, 0o600);

    await appendMarkedLocalExclude(fixture.repo, "# pi-workspaces: c", "c-dir/");

    expect((await stat(excludePath)).mode & 0o777).toBe(0o600);
    const content = await readLocalExcludeContent(excludePath);
    expect(content).toContain("hand-written/\n");
    expect(content).toContain("# pi-workspaces: c\nc-dir/\n");
  });
});

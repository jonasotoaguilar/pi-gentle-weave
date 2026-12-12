/**
 * ODD task-file builders for the deterministic part of the PRD section 13 fixture matrix.
 *
 * The documents match the format `parseOddTaskFile` reads (title, `## Specs` bullets and the
 * `## Tasks` table with an `ID` and a `Status` column), so feature binding and progress parsing
 * can be exercised with more than one feature without copying markdown into every test.
 */

import { writeFileAt } from "../core/git/helpers.ts";

export interface OddSpecFixture {
  /** Spec id, for example `S1`. */
  id: string;
  text: string;
}

export interface OddTaskFixture {
  id: string;
  specs: readonly string[];
  work: string;
  route?: string;
  status?: string;
}

export interface OddDocumentFixture {
  title: string;
  specs: readonly OddSpecFixture[];
  tasks: readonly OddTaskFixture[];
  log?: readonly string[];
}

function row(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

/** Render one `odd/tasks/<feature>.md` document. */
export function oddDocument(fixture: OddDocumentFixture): string {
  const lines = [
    `# ${fixture.title}`,
    "",
    "## Specs",
    "",
    ...fixture.specs.map((spec) => `- ${spec.id}: ${spec.text}`),
    "",
    "## Tasks",
    "",
    row(["ID", "Specs", "Work", "Route", "Status"]),
    row(["---", "---", "---", "---", "---"]),
    ...fixture.tasks.map((task) =>
      row([
        task.id,
        task.specs.join(","),
        task.work,
        task.route ?? "worker",
        task.status ?? "todo",
      ]),
    ),
    "",
    "## Log",
    "",
    ...(fixture.log ?? ["- L1: fixture log entry"]),
    "",
  ];
  return lines.join("\n");
}

/**
 * Two features in different progress states: `alpha` is half done and `beta` has not started.
 * A fixture that requests another slug gets a deterministic three-task document instead.
 */
export const ODD_FEATURES: Readonly<Record<string, OddDocumentFixture>> = {
  alpha: {
    title: "alpha — workspace isolation",
    specs: [
      { id: "S1", text: "isolate every write-capable worker" },
      { id: "S2", text: "reconcile results into the parent" },
    ],
    tasks: [
      { id: "T1", specs: ["S1"], work: "Provision the workspace", status: "done" },
      { id: "T2", specs: ["S1"], work: "Route the session", status: "done" },
      { id: "T3", specs: ["S2"], work: "Capture the changeset", status: "in progress" },
      { id: "T4", specs: ["S2"], work: "Integrate the result" },
    ],
  },
  beta: {
    title: "beta — diagnostics",
    specs: [
      { id: "S1", text: "report capabilities" },
      { id: "S2", text: "report recovery actions" },
    ],
    tasks: [
      { id: "T1", specs: ["S1"], work: "Collect the report" },
      { id: "T2", specs: ["S2"], work: "Render the report" },
    ],
  },
};

/** Slugs written when a fixture asks for ODD documents without naming the features. */
export const DEFAULT_ODD_FEATURES: readonly string[] = ["alpha", "beta"];

function documentFor(slug: string): OddDocumentFixture {
  const known = ODD_FEATURES[slug];
  if (known !== undefined) return known;
  return {
    title: `${slug} — fixture feature`,
    specs: [{ id: "S1", text: `first spec of ${slug}` }],
    tasks: [
      { id: "T1", specs: ["S1"], work: `first task of ${slug}` },
      { id: "T2", specs: ["S1"], work: `second task of ${slug}` },
      { id: "T3", specs: ["S1"], work: `third task of ${slug}` },
    ],
  };
}

/**
 * Write `odd/tasks/<slug>.md` for every requested feature.
 * Returns slug -> repository-relative path so a test can bind and compare the exact identity.
 */
export async function writeOddFeatures(
  repoPath: string,
  features: readonly string[] = DEFAULT_ODD_FEATURES,
): Promise<Record<string, string>> {
  const written: Record<string, string> = {};
  for (const slug of features) {
    const path = `odd/tasks/${slug}.md`;
    await writeFileAt(repoPath, path, oddDocument(documentFor(slug)));
    written[slug] = path;
  }
  return written;
}

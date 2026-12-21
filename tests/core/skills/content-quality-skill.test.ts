import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RULES, type RuleDescriptor } from "../../../lib/content-quality/policy/catalog.ts";
import { parseManifestObject, parseTriggersManifest } from "../../../lib/skills/skill-triggers.ts";

const SKILL_DIR = fileURLToPath(new URL("../../../skills/content-quality", import.meta.url));
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");
const REFERENCE = "comments-and-docstrings.md";
const REFERENCE_FILE = path.join(SKILL_DIR, "references", REFERENCE);

/** Exact citation URLs required where a rule claims guidance/experimental evidence. */
const REQUIRED_URLS = [
  "https://doi.org/10.1007/s10664-023-10425-5",
  "https://arxiv.org/abs/1806.04616",
  "https://developers.google.com/style/timeless-documentation",
  "https://google.github.io/styleguide/docguide/best_practices.html",
  "https://arxiv.org/abs/2403.00251",
  "https://developers.google.com/tech-writing/two/sample-code",
  "https://github.com/openai/codex/blob/rust-v0.114.0/codex-rs/core/templates/model_instructions/gpt-5.2-codex_instructions_template.md",
  "https://www.anthropic.com/research/claude-code-best-practices",
  "https://docs.cloud.google.com/gemini/docs/code-review/style-guide",
  "https://doi.org/10.5281/zenodo.24660207",
  "https://arxiv.org/abs/2504.14119",
  "https://arxiv.org/abs/2506.11007",
  "https://doi.org/10.1145/3832783.3834359",
  "https://arxiv.org/abs/2406.14836",
  "https://doi.org/10.1145/3793302.3793588",
  "https://github.com/werf/werf/blob/main/AGENTS.md",
  "https://github.com/srnichols/plan-forge/blob/master/.github/instructions/clean-code.instructions.md",
  "https://vergeops.com/articles/commenting-code-for-ai-agents/",
  "https://dev.to/newellpaul/comments-considered-harmful-3oc2",
  "https://spinsirr.github.io/blog/why-agents-make-stale-comments-expensive/",
  "https://dawid-aleksander-walczak.com/blog/ban-comments-in-agent-written-code/",
];

/** Allowed source domains for citations appearing in the skill corpus. */
const ALLOWED_SOURCE_DOMAINS = [
  "doi.org",
  "arxiv.org",
  "google.com",
  "github.io",
  "googleapis.com",
  "github.com",
  "anthropic.com",
  "cloud.google.com",
  "vergeops.com",
  "dev.to",
  "dawid-aleksander-walczak.com",
];

const SECTION_ORDER = [
  "## Activation Contract",
  "## Hard Rules",
  "## Decision Gates",
  "## Execution Steps",
  "## Output Contract",
  "## References",
];

const RULE_ID_PATTERN = /CQ-(?:COM|DST|UI|CLI|TXT|TOOL|DOC|AGT)-\d{3}/g;

function skillText(): string {
  return readFileSync(SKILL_FILE, "utf8");
}

function frontMatter(text: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
}

function referenceText(): string {
  return readFileSync(REFERENCE_FILE, "utf8");
}

function ruleById(id: string): RuleDescriptor {
  const rule = RULES.find((candidate) => candidate.id === id);
  if (!rule) throw new Error(`unknown catalog rule ${id}`);
  return rule;
}

/** The `## Surface checklist` section of the reference (to the next heading or EOF). */
function checklistSection(text: string): string {
  const start = text.indexOf("\n## Surface checklist");
  if (start === -1) return "";
  const rest = text.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  return next === -1 ? rest : rest.slice(0, next);
}

function sourcesSection(text: string): string {
  const start = text.indexOf("\n## Sources and tiers");
  if (start === -1) return "";
  const rest = text.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("content-quality skill package", () => {
  it("declares valid frontmatter: name matches the directory, one-line trigger description, license and metadata", () => {
    const head = frontMatter(skillText());
    expect(path.basename(SKILL_DIR)).toBe("content-quality");
    expect(head).toContain("name: content-quality");
    expect(head).toContain("license: Apache-2.0");
    expect(head).toMatch(/metadata:\r?\n\s+author: \S+/);
    expect(head).toMatch(/version: "\d+\.\d+"/);
    const description = /^description: "(.*)"$/m.exec(head)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(40);
    expect(description).toMatch(/^Trigger:/);
    for (const trigger of ["comment", "docstring"]) {
      expect(description.toLowerCase(), trigger).toContain(trigger);
    }
    // The repo-wide comment audit is a trigger too: the skill is read before it runs.
    expect(description.toLowerCase()).toContain("comments_audit");
    expect(description.toLowerCase()).toContain("audit");
    // The comments-only scope keeps other surfaces out of the trigger description.
    for (const outOfScope of ["UI", "CLI", "README", "ADR", "tool description"]) {
      expect(description, outOfScope).not.toContain(outOfScope);
    }
  });

  it("follows the skill style-guide section order", () => {
    const text = skillText();
    let last = -1;
    for (const heading of SECTION_ORDER) {
      const index = text.indexOf(`\n${heading}\n`);
      expect(index, heading).toBeGreaterThan(last);
      last = index;
    }
  });

  it("keeps SKILL.md within the style-guide byte budget", () => {
    const bytes = Buffer.byteLength(readFileSync(SKILL_FILE), "utf8");
    expect(bytes).toBeLessThanOrEqual(4000);
  });

  it("ships hooks/triggers.json with only the comments_audit readFirst gate (S3)", () => {
    const manifestFile = path.join(SKILL_DIR, "hooks", "triggers.json");
    expect(existsSync(manifestFile)).toBe(true);
    const text = readFileSync(manifestFile, "utf8");
    const doc = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(doc).sort()).toEqual([
      "enabled",
      "posttool",
      "pretool",
      "prompt",
      "readFirst",
    ]);
    expect(doc).toEqual({
      enabled: true,
      prompt: [],
      pretool: {},
      posttool: {},
      readFirst: ["comments_audit"],
    });
    expect(parseTriggersManifest(text)).toEqual({
      enabled: true,
      bash: [],
      read: [],
      write: [],
      edit: [],
      prompt: [],
      readFirst: ["comments_audit"],
    });
    expect(parseManifestObject(doc)?.readFirst).toEqual(["comments_audit"]);
  });

  it("states that project files and nearby text win over generic defaults", () => {
    const text = skillText();
    expect(text).toMatch(/match the repository's existing conventions/i);
    expect(text).toMatch(/nearby text/i);
    expect(text).toMatch(/before applying any generic default/i);
  });

  it("states the comments-only scope and carries no restatement of removed surfaces", () => {
    for (const text of [skillText(), referenceText()]) {
      expect(text).toMatch(/code comments? (?:are|is) the whole scope|code comment or docstring/i);
      expect(text).not.toMatch(/out of scope/i);
      expect(text).not.toMatch(/architecture-docs/);
      expect(text).not.toMatch(/user-facing|agent-facing|CLI conventions/i);
    }
  });

  it("links exactly one reference from SKILL.md and every link resolves to a shipped file", () => {
    const text = skillText();
    const links = [...text.matchAll(/\]\((references\/[^)\s]+)\)/g)].map((match) => match[1] ?? "");
    expect(new Set(links)).toEqual(new Set(["references/comments-and-docstrings.md"]));
    for (const link of links) {
      expect(existsSync(path.join(SKILL_DIR, link)), link).toBe(true);
    }
    expect(readdirSync(path.join(SKILL_DIR, "references"))).toEqual([REFERENCE]);
  });

  it("catalog parity: every one of the 11 rule ids appears in the one reference checklist", () => {
    expect(RULES).toHaveLength(11);
    const checklist = checklistSection(referenceText());
    expect(checklist).not.toBe("");
    for (const rule of RULES) {
      expect(checklist, `${rule.id} in checklist`).toContain(rule.id);
    }
  });

  it("catalog parity: no unknown or removed rule id appears in SKILL.md or the reference", () => {
    const known = new Set(RULES.map((rule) => rule.id));
    for (const text of [skillText(), referenceText()]) {
      for (const id of text.match(RULE_ID_PATTERN) ?? []) {
        expect(known.has(id), id).toBe(true);
      }
    }
    const found = new Set(referenceText().match(RULE_ID_PATTERN) ?? []);
    expect([...found].sort()).toEqual(RULES.map((rule) => rule.id).sort());
  });

  it("carries the audit-corrected tiers and exact citations in Sources and tiers", () => {
    const sources = sourcesSection(referenceText());
    expect(sources).not.toBe("");
    for (const url of REQUIRED_URLS) {
      expect(sources, url).toContain(url);
    }
    // Corrected tiers: CQ-COM-003 is an objective editorial marker rule (no issue-ref
    // requirement), CQ-COM-005 and CQ-COM-008 are editorial.
    expect(ruleById("CQ-COM-003").evidence).toBe("editorial");
    expect(ruleById("CQ-COM-003").summary).not.toMatch(/owner/i);
    expect(ruleById("CQ-COM-003").summary).not.toMatch(/issue/i);
    expect(ruleById("CQ-COM-005").evidence).toBe("editorial");
    expect(ruleById("CQ-COM-008").evidence).toBe("editorial");
    expect(ruleById("CQ-COM-008").severity).toBe("info");
    expect(ruleById("CQ-COM-009").evidence).toBe("editorial");
    expect(ruleById("CQ-COM-009").severity).toBe("warning");
    for (const rule of RULES) {
      const line = sources.split("\n").find((entry) => entry.includes(rule.id)) ?? "";
      expect(line, `${rule.id} tier line`).toContain(rule.evidence);
      if (rule.evidence === "guidance" || rule.evidence === "experimental") {
        expect(line, `${rule.id} cites a URL`).toMatch(/https:\/\//);
      }
    }
    // The reference states the tier policy itself.
    expect(sources).toMatch(/editorial/);
    expect(sources).toMatch(/never presented as sourced/);
    // Research consensus: markers, fragile paths, stale comments, tiers labelled honestly.
    const reference = referenceText();
    expect(reference).toMatch(/TODO\/FIXME\/XXX\/HACK/);
    expect(reference).not.toContain("CQ-DST-002");
    expect(reference).not.toMatch(/sibling sections/i);
    expect(sources).toMatch(/vendor/i);
    expect(sources).toMatch(/practitioner/i);
    expect(sources).toMatch(/experimental/i);
    expect(sources).toMatch(/editorial/i);
  });

  it("has no CLI-only, agent/guard, docs, or user-facing sections and no forbidden upstream names", () => {
    const corpus = [skillText(), referenceText()];
    for (const text of corpus) {
      expect(text).not.toMatch(/clig\.dev|diataxis|martinfowler|pi-code-intelligence/i);
      expect(text).not.toMatch(/^## .*(\bCLI\b|\bagent\b|\btool\b|\bguard\b|\bdocs\b|UI copy)/im);
      for (const match of text.matchAll(/https?:\/\/([^\s/)"]+)/gi)) {
        const domain = (match[1] ?? "").toLowerCase();
        expect(
          ALLOWED_SOURCE_DOMAINS.some(
            (allowed) => domain === allowed || domain.endsWith(`.${allowed}`),
          ),
          domain,
        ).toBe(true);
      }
    }
  });
});

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RULES, type RuleDescriptor } from "../../../lib/content-quality/policy/catalog.ts";
import { parseManifestObject, parseTriggersManifest } from "../../../lib/skills/skill-triggers.ts";

const SKILL_DIR = fileURLToPath(new URL("../../../skills/content-quality", import.meta.url));
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");
const SOURCES_FILE = fileURLToPath(
  new URL("../../../docs/features/content-quality/sources.md", import.meta.url),
);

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
];

const RULE_ID_PATTERN = /CQ-(?:COM|DST|UI|CLI|TXT|TOOL|DOC|AGT)-\d{3}/g;

/** The concrete rule the skill must state for every catalog rule id. */
const RULE_PROBES: Record<string, RegExp> = {
  "CQ-COM-001": /commented-out code/i,
  "CQ-COM-002": /decorative banners/i,
  "CQ-COM-003": /TODO\/FIXME\/XXX\/HACK/,
  "CQ-COM-004": /Add a fact the reader cannot recover/i,
  "CQ-COM-005": /never the change or the session/i,
  "CQ-COM-006": /out-of-scope symbol or missing path/i,
  "CQ-COM-007": /One fact, one home/i,
  "CQ-COM-008": /comments left unchanged[\s\S]*beside code you just changed/i,
  "CQ-COM-009": /planning ids or PRD section references/i,
  "CQ-COM-010": /future-intent placeholder/i,
  "CQ-COM-011": /check suppression without a stated reason/i,
  "CQ-DST-001": /Update a docstring when an identifier beside it changes/i,
  "CQ-DST-003": /contract the signature[\s\S]*cannot carry/i,
};

function skillText(): string {
  return readFileSync(SKILL_FILE, "utf8");
}

function sourcesText(): string {
  return readFileSync(SOURCES_FILE, "utf8");
}

function frontMatter(text: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
}

function ruleById(id: string): RuleDescriptor {
  const rule = RULES.find((candidate) => candidate.id === id);
  if (!rule) throw new Error(`unknown catalog rule ${id}`);
  return rule;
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
    expect(readdirSync(path.join(SKILL_DIR, "hooks"))).toContain("triggers.json");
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
    const text = skillText();
    expect(text).toMatch(/code comments? (?:are|is) the whole scope|code comment or docstring/i);
    expect(text).not.toMatch(/out of scope/i);
    expect(text).not.toMatch(/architecture-docs/);
    expect(text).not.toMatch(/user-facing|agent-facing|CLI conventions/i);
    expect(text).toMatch(/TODO\/FIXME\/XXX\/HACK/);
  });

  it("ships as one self-contained SKILL.md with no reference files", () => {
    expect(readdirSync(SKILL_DIR).sort()).toEqual(["SKILL.md", "hooks"]);
    expect(skillText()).not.toMatch(/\]\(references\//);
  });

  it("catalog parity: every catalog rule is represented by a stated rule in SKILL.md", () => {
    expect(RULES).toHaveLength(13);
    const text = skillText();
    for (const rule of RULES) {
      const probe = RULE_PROBES[rule.id];
      expect(probe, `${rule.id} probe`).toBeInstanceOf(RegExp);
      expect(text, `${rule.id} in SKILL.md`).toMatch(probe as RegExp);
    }
    expect(Object.keys(RULE_PROBES).sort()).toEqual(RULES.map((rule) => rule.id).sort());
  });

  it("catalog parity: no unknown or removed rule id appears in SKILL.md", () => {
    const known = new Set(RULES.map((rule) => rule.id));
    for (const id of skillText().match(RULE_ID_PATTERN) ?? []) {
      expect(known.has(id), id).toBe(true);
    }
  });

  it("keeps the audit-corrected tiers and exact citations in the maintainer sources doc", () => {
    const sources = sourcesText();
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
    expect(sources).toMatch(/editorial/);
    expect(sources).toMatch(/never presented as sourced/);
    expect(sources).not.toContain("CQ-DST-002");
    expect(sources).not.toMatch(/sibling sections/i);
    expect(sources).toMatch(/vendor/i);
    expect(sources).toMatch(/practitioner/i);
    expect(sources).toMatch(/experimental/i);
  });

  it("has no CLI-only, agent/guard, docs, or user-facing sections and no forbidden upstream names", () => {
    const corpus = [skillText(), sourcesText()];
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

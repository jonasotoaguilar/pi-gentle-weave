import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RULES,
  type RuleDescriptor,
  type Surface,
} from "../../../lib/content-quality/policy/catalog.ts";

const SKILL_DIR = fileURLToPath(new URL("../../../skills/content-quality", import.meta.url));
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");

/** Catalog surface → the progressive-disclosure reference that owns its rules. */
const SURFACE_REFERENCE: Record<Surface, string> = {
  comment: "references/comments-and-docstrings.md",
  docstring: "references/comments-and-docstrings.md",
  "ui.copy": "references/ui-copy.md",
  "cli.text": "references/cli-text.md",
  "agent.tool": "references/agent-tools.md",
  docs: "references/docs.md",
};

const REFERENCE_FILES = [...new Set(Object.values(SURFACE_REFERENCE))];

const PREFERENCE_RULE_IDS = ["CQ-UI-005", "CQ-UI-006"];

/** Foundation sources (proposal §13) allowed to appear as cited origins. */
const ALLOWED_SOURCE_DOMAINS = [
  "gov.uk",
  "nngroup.com",
  "microsoft.com",
  "google.com",
  "w3.org",
  "diataxis.fr",
  "clig.dev",
  "anthropic.com",
  "openai.com",
  "martinfowler.com",
];

const SECTION_ORDER = [
  "## Activation Contract",
  "## Hard Rules",
  "## Decision Gates",
  "## Execution Steps",
  "## Output Contract",
  "## References",
];

const RULE_ID_PATTERN = /CQ-(?:COM|DST|UI|CLI|TOOL|DOC)-\d{3}/g;

function skillText(): string {
  return readFileSync(SKILL_FILE, "utf8");
}

function frontMatter(text: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
}

function referenceText(relative: string): string {
  return readFileSync(path.join(SKILL_DIR, relative), "utf8");
}

/** Ids of catalog rules whose surface maps to the given reference file. */
function ownRuleIds(relative: string): string[] {
  return RULES.filter((rule) => SURFACE_REFERENCE[rule.surface] === relative).map(
    (rule) => rule.id,
  );
}

/** The `## Surface checklist` section of a reference (to the next heading or EOF). */
function checklistSection(text: string): string {
  const start = text.indexOf("\n## Surface checklist");
  if (start === -1) return "";
  const rest = text.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  return next === -1 ? rest : rest.slice(0, next);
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
    for (const trigger of [
      "comment",
      "docstring",
      "UI",
      "TUI",
      "CLI",
      "tool description",
      "README",
      "ADR",
    ]) {
      expect(description.toLowerCase(), trigger).toContain(trigger.toLowerCase());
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

  it("ships no hooks/triggers.json (the description triggers; the hook module corrects)", () => {
    expect(existsSync(path.join(SKILL_DIR, "hooks", "triggers.json"))).toBe(false);
  });

  it("states that project files and nearby text win over generic defaults", () => {
    const text = skillText();
    expect(text).toMatch(/match the repository's existing conventions/i);
    expect(text).toMatch(/nearby text/i);
    expect(text).toMatch(/before applying any generic default/i);
  });

  it("links every reference from SKILL.md and every link resolves to a shipped file", () => {
    const text = skillText();
    const links = [...text.matchAll(/\]\((references\/[^)\s]+)\)/g)].map((match) => match[1] ?? "");
    expect(new Set(links)).toEqual(new Set(REFERENCE_FILES));
    for (const link of links) {
      expect(existsSync(path.join(SKILL_DIR, link)), link).toBe(true);
    }
  });

  it("catalog parity: every one of the 26 rule ids appears in the reference of its own surface", () => {
    expect(RULES).toHaveLength(26);
    for (const rule of RULES) {
      const text = referenceText(SURFACE_REFERENCE[rule.surface]);
      expect(text, `${rule.id} in ${SURFACE_REFERENCE[rule.surface]}`).toContain(rule.id);
    }
  });

  it("catalog parity: no unknown rule id appears, and ids stay in their own surface reference", () => {
    const known = new Set(RULES.map((rule) => rule.id));
    const corpus = [skillText(), ...REFERENCE_FILES.map(referenceText)];
    for (const text of corpus) {
      for (const id of text.match(RULE_ID_PATTERN) ?? []) {
        expect(known.has(id), id).toBe(true);
      }
    }
    for (const relative of REFERENCE_FILES) {
      const found = new Set(referenceText(relative).match(RULE_ID_PATTERN) ?? []);
      expect([...found].sort(), relative).toEqual([...ownRuleIds(relative)].sort());
    }
  });

  it("catalog parity: every default-on rule is listed in its reference surface checklist", () => {
    for (const relative of REFERENCE_FILES) {
      const checklist = checklistSection(referenceText(relative));
      expect(checklist, `${relative} checklist heading`).not.toBe("");
      for (const id of ownRuleIds(relative)) {
        if (ruleById(id).level !== "off") {
          expect(checklist, `${id} in ${relative} checklist`).toContain(id);
        }
      }
    }
  });

  it("marks CQ-UI-005 and CQ-UI-006 as project preferences that stay off unless enabled", () => {
    const text = referenceText(SURFACE_REFERENCE["ui.copy"]);
    for (const id of PREFERENCE_RULE_IDS) {
      expect(ruleById(id).level).toBe("off");
      expect(ruleById(id).kind).toBe("preference");
      const lines = text.split("\n").filter((line) => line.includes(id));
      expect(lines.length, id).toBeGreaterThan(0);
      expect(
        lines.some((line) => /preference/i.test(line) && /off unless/i.test(line)),
        `${id} marked as off-by-default preference`,
      ).toBe(true);
    }
  });

  it("cites only foundation sources: no upstream project names or repository links", () => {
    const corpus = [skillText(), ...REFERENCE_FILES.map(referenceText)];
    for (const text of corpus) {
      expect(text).not.toMatch(/github\.com/i);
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

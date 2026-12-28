import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../parser/parseFrontmatter";
import {
  MAX_SKILL_COMPATIBILITY_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  parseSkillMarkdown,
  validateSkillSpec,
} from "../parser/validateSpec";

describe("parseFrontmatter", () => {
  it("parses standard frontmatter fields, quotes, escapes, comments, and body", () => {
    const md = [
      "\uFEFF---",
      "# top comment",
      "name: pdf-processing",
      'description: "Extract text\\nfrom \\"PDF\\" files" # inline comment',
      "license: 'Apache-2.0''s terms'",
      "compatibility: Requires python3 >= 3.10",
      "allowed-tools: Bash(python:*) Read",
      "metadata:",
      "  author: acme-team",
      "  version: 2.1",
      "---",
      "",
      "# PDF Guide",
      "Step 1: inspect file.",
    ].join("\r\n");

    const parsed = parseFrontmatter(md);
    expect(parsed.data).toStrictEqual({
      name: "pdf-processing",
      description: 'Extract text\nfrom "PDF" files',
      license: "Apache-2.0's terms",
      compatibility: "Requires python3 >= 3.10",
      "allowed-tools": "Bash(python:*) Read",
      metadata: {
        author: "acme-team",
        version: "2.1",
      },
    });
    expect(parsed.body).toBe("# PDF Guide\nStep 1: inspect file.");
  });

  it("preserves internal colons in unquoted description values per agentskills.io lenient guidance", () => {
    const md = [
      "---",
      "name: colon-skill",
      "description: Use this skill when: the user asks about PDFs: merging or extracting.",
      "---",
      "Body text.",
    ].join("\n");

    const parsed = parseFrontmatter(md);
    expect(parsed.data.description).toBe(
      "Use this skill when: the user asks about PDFs: merging or extracting.",
    );
  });

  it("parses folded (>, >-) and literal (|, |-, |+) multiline block scalars", () => {
    const md = [
      "---",
      "name: block-scalars",
      "description: >-",
      "  Line one",
      "  line two.",
      "",
      "  Paragraph two.",
      "compatibility: |",
      "  line A",
      "  line B",
      "license: |+",
      "  MIT",
      "",
      "metadata:",
      "  notes: |-",
      "    multi",
      "    note",
      "---",
      "Instructions.",
    ].join("\n");

    const parsed = parseFrontmatter(md);
    expect(parsed.data.description).toBe("Line one line two.\nParagraph two.");
    expect(parsed.data.compatibility).toBe("line A\nline B\n");
    expect(parsed.data.license).toBe("MIT\n\n");
    expect(parsed.data.metadata).toStrictEqual({ notes: "multi\nnote" });
  });

  it("parses flow arrays and indented block sequences", () => {
    const md = [
      "---",
      "name: list-tools",
      "description: Supports list syntax.",
      "allowed-tools: [\"Read\", 'Write''s', Bash]",
      "tags:",
      "  - alpha",
      "  - beta",
      "---",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatter(md);
    expect(parsed.data["allowed-tools"]).toStrictEqual([
      "Read",
      "Write's",
      "Bash",
    ]);
    expect(parsed.data.tags).toStrictEqual(["alpha", "beta"]);
  });

  it("throws on missing delimiters, unterminated quotes, or malformed syntax", () => {
    expect(() => parseFrontmatter("# No frontmatter")).toThrow(
      "SKILL.md must begin with a YAML frontmatter block",
    );
    expect(() => parseFrontmatter("---\nname: unclosed\n")).toThrow(
      "missing a closing `---` delimiter",
    );
    expect(() =>
      parseFrontmatter('---\nname: "unterminated\n---\nBody'),
    ).toThrow("Unterminated double-quoted string");
    expect(() =>
      parseFrontmatter("---\nname: 'unterminated\n---\nBody"),
    ).toThrow("Unterminated single-quoted string");
    expect(() =>
      parseFrontmatter('---\nname: "ok" trailing\n---\nBody'),
    ).toThrow("Invalid trailing characters");
    expect(() => parseFrontmatter("---\n  indented: bad\n---\nBody")).toThrow(
      "Unexpected indentation",
    );
    expect(() =>
      parseFrontmatter("---\nnot a key value line\n---\nBody"),
    ).toThrow("Malformed line");
    expect(() =>
      parseFrontmatter("---\nallowed-tools: [a, b\n---\nBody"),
    ).toThrow("Unterminated flow array");
    expect(() =>
      parseFrontmatter("---\nmetadata:\n  - a\n  k: v\n---\nBody"),
    ).toThrow("Mixed mapping and sequence");
    expect(() =>
      parseFrontmatter("---\nmetadata:\n  k: v\n  - a\n---\nBody"),
    ).toThrow("Mixed sequence and mapping");
    expect(() =>
      parseFrontmatter("---\nmetadata:\n  not valid line\n---\nBody"),
    ).toThrow("Malformed indented line");
    expect(() => parseFrontmatter("---\nname: 'ok' extra\n---\nBody")).toThrow(
      "Invalid trailing characters",
    );
    expect(() =>
      parseFrontmatter('---\nallowed-tools: ["unterminated]\n---\nBody'),
    ).toThrow("Unterminated quoted element");
  });

  it("handles escape sequences, ... delimiter, empty flow arrays, folded indented blocks, and validation edge cases", () => {
    const md = [
      "---",
      'name: "escape-test"',
      'description: "tab\\tcr\\rbs\\\\other\\x"',
      "allowed-tools: []",
      "compatibility: >",
      "  line1",
      "    indented",
      "  line2",
      "...",
      "Body after dots.",
    ].join("\n");

    const raw = parseFrontmatter(md);
    expect(raw.data.description).toBe("tab\tcr\rbs\\other\\x");
    expect(raw.data["allowed-tools"]).toStrictEqual([]);
    expect(raw.data.compatibility).toBe("line1\n  indented\nline2\n");
    expect(raw.body).toBe("Body after dots.");

    expect(() =>
      parseSkillMarkdown(
        "---\nname: ok\ndescription: ok\nallowed-tools:\n  k: v\n---\n",
      ),
    ).toThrow("must be a space-separated string or string list");

    const parsedWithArray = parseSkillMarkdown(
      "---\nname: arr-tools\ndescription: ok\nallowed-tools:\n  - Read\n  - Write\n---\nBody",
    );
    expect(parsedWithArray.allowedTools).toStrictEqual(["Read", "Write"]);

    expect(() =>
      parseSkillMarkdown(
        "---\nname: ok\ndescription: ok\nmetadata: not-a-map\n---\n",
      ),
    ).toThrow("must be a key-value mapping");

    expect(() =>
      parseSkillMarkdown(
        `---\nname: ok\ndescription: ${"x".repeat(MAX_SKILL_DESCRIPTION_LENGTH + 2)}\n---\n`,
        { validation: "lenient" },
      ),
    ).not.toThrow();

    expect(() =>
      parseSkillMarkdown("---\ndescription: ok\n---\n", {
        validation: "lenient",
      }),
    ).toThrow("name is required");

    expect(() => {
      validateSkillSpec(
        { name: "ok", description: "  ", instructions: "" },
        "lenient",
      );
    }).toThrow("description is required");

    expect(() => {
      validateSkillSpec({
        name: "full-spec",
        description: "Complete metadata.",
        license: "MIT",
        compatibility: "node >= 20",
        metadata: { author: "team" },
        allowedTools: ["Read"],
        instructions: "Do work.",
      });
    }).not.toThrow();
  });
});

describe("parseSkillMarkdown & validateSkillSpec", () => {
  it("validates Unicode lowercase names and normalizes allowed-tools", () => {
    const md = [
      "---",
      "name: café-2026",
      "description: Handles coffee data.",
      "allowed-tools: Read   Write",
      "---",
      "# Brew",
    ].join("\n");

    const doc = parseSkillMarkdown(md, { dirName: "café-2026" });
    expect(doc).toStrictEqual({
      name: "café-2026",
      description: "Handles coffee data.",
      allowedTools: ["Read", "Write"],
      instructions: "# Brew",
      warnings: [],
    });
  });

  it("rejects spec violations in strict mode", () => {
    const invalidNames = [
      "Uppercase",
      "-leading",
      "trailing-",
      "double--hyphen",
      "has space",
      "a".repeat(MAX_SKILL_NAME_LENGTH + 1),
    ];

    for (const badName of invalidNames) {
      expect(() =>
        parseSkillMarkdown(`---\nname: ${badName}\ndescription: Valid.\n---\n`),
      ).toThrow("Invalid SKILL.md frontmatter");
    }

    expect(() =>
      parseSkillMarkdown(
        `---\nname: ok-name\ndescription: ${"x".repeat(MAX_SKILL_DESCRIPTION_LENGTH + 1)}\n---\n`,
      ),
    ).toThrow("Invalid SKILL.md frontmatter");

    expect(() =>
      parseSkillMarkdown(
        `---\nname: ok-name\ndescription: Ok\ncompatibility: ${"c".repeat(MAX_SKILL_COMPATIBILITY_LENGTH + 1)}\n---\n`,
      ),
    ).toThrow("Invalid SKILL.md frontmatter");

    expect(() =>
      parseSkillMarkdown("---\nname: skill-a\ndescription: Ok\n---\n", {
        dirName: "skill-b",
      }),
    ).toThrow('must match parent directory name "skill-b"');
  });

  it("warns and still loads name/dir/compatibility quirks in lenient mode, while hard-failing missing description", () => {
    const warnings: string[] = [];
    const doc = parseSkillMarkdown(
      [
        "---",
        "name: Bad_Name--Here",
        "description: Useful skill.",
        `compatibility: ${"c".repeat(MAX_SKILL_COMPATIBILITY_LENGTH + 5)}`,
        "---",
        "Body",
      ].join("\n"),
      {
        dirName: "other-dir",
        validation: "lenient",
        onWarning: (msg) => warnings.push(msg),
      },
    );

    expect(doc.name).toBe("Bad_Name--Here");
    expect(doc.instructions).toBe("Body");
    expect(warnings.length).toBe(3);

    const fallbackWarnings: string[] = [];
    const fallbackDoc = parseSkillMarkdown(
      "---\ndescription: Desc only\n---\nBody",
      {
        dirName: "fallback-name",
        validation: "lenient",
        onWarning: (msg) => fallbackWarnings.push(msg),
      },
    );
    expect(fallbackDoc.name).toBe("fallback-name");
    expect(fallbackWarnings.length).toBe(1);

    expect(() =>
      parseSkillMarkdown("---\nname: ok\n---\nBody", { validation: "lenient" }),
    ).toThrow("description is required");
  });

  it("validates programmatic SkillSpec objects in strict and lenient modes", () => {
    expect(() => {
      validateSkillSpec({
        name: "valid-skill",
        description: "Does something helpful.",
        instructions: "Follow these steps.",
      });
    }).not.toThrow();

    expect(() => {
      validateSkillSpec({
        name: "bad--name",
        description: "Does something helpful.",
        instructions: "Follow these steps.",
      });
    }).toThrow('Invalid SkillSpec "bad--name"');

    expect(() => {
      validateSkillSpec(
        {
          name: "Bad_Name",
          description: "Allowed in lenient mode.",
          instructions: "Steps",
        },
        "lenient",
      );
    }).not.toThrow();

    expect(() => {
      validateSkillSpec(
        { name: "", description: "Missing name", instructions: "" },
        "lenient",
      );
    }).toThrow("name is required");
  });
});

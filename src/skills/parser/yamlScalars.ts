/** Strip trailing inline `# ...` comments preceded by whitespace. */
export function stripInlineComment(raw: string): string {
  for (let i = 0; i < raw.length; i += 1) {
    if (
      raw[i] === "#" &&
      (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")
    ) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function unescapeDoubleQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[i + 1];
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      default:
        out += `\\${next}`;
        break;
    }
  }
  return out;
}

/**
 * Parse a YAML scalar value from a `SKILL.md` frontmatter line.
 *
 * Unquoted scalars intentionally preserve internal colons (e.g.
 * `description: Use when: user needs PDFs`) per `agentskills.io` lenient parsing.
 */
export function parseYamlScalar(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return "";

  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const trailing = trimmed.slice(i + 1).trim();
        if (trailing.length === 0 || trailing.startsWith("#")) {
          return unescapeDoubleQuoted(trimmed.slice(1, i));
        }
        throw new Error(
          `Invalid trailing characters after quoted string: ${trimmed}`,
        );
      }
    }
    throw new Error(
      `Unterminated double-quoted string in frontmatter: ${trimmed}`,
    );
  }

  if (trimmed.startsWith("'")) {
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i += 1;
          continue;
        }
        const trailing = trimmed.slice(i + 1).trim();
        if (trailing.length === 0 || trailing.startsWith("#")) {
          return trimmed.slice(1, i).replaceAll("''", "'");
        }
        throw new Error(
          `Invalid trailing characters after quoted string: ${trimmed}`,
        );
      }
    }
    throw new Error(
      `Unterminated single-quoted string in frontmatter: ${trimmed}`,
    );
  }

  return stripInlineComment(trimmed);
}

/** Parse a YAML inline flow array such as `["Read", Bash]`. */
export function parseYamlFlowArray(rawValue: string): string[] {
  const trimmed = stripInlineComment(rawValue.trim());
  if (!trimmed.endsWith("]")) {
    throw new Error(`Unterminated flow array in frontmatter: ${trimmed}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];

  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === '"') {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += "'";
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      const parsed = parseYamlScalar(current);
      if (parsed.length > 0) items.push(parsed);
      current = "";
      continue;
    }
    current += ch;
  }

  if (quote !== null) {
    throw new Error(`Unterminated quoted element in flow array: ${trimmed}`);
  }
  const parsed = parseYamlScalar(current);
  if (parsed.length > 0) items.push(parsed);
  return items;
}

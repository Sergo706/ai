import { parseYamlFlowArray, parseYamlScalar } from "./yamlScalars";

/** Raw result of splitting a `SKILL.md` document into frontmatter and body. */
export interface RawFrontmatterResult {
  /** Parsed top-level key/value entries from the YAML frontmatter block. */
  data: Record<string, unknown>;
  /** Markdown instructions following the closing `---` delimiter. */
  body: string;
}

const FRONTMATTER_OPEN = /^---[ \t]*$/;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const TOP_LEVEL_KEY = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/;
const BLOCK_SCALAR_HEADER = /^([|>])([+-])?(?:[1-9])?[ \t]*(?:#.*)?$/;

function countIndent(line: string): number {
  let indent = 0;
  while (indent < line.length && line[indent] === " ") indent += 1;
  return indent;
}

function collectBlockScalar(
  lines: readonly string[],
  startIndex: number,
  style: "|" | ">",
  chomp: "" | "-" | "+",
): { value: string; nextIndex: number } {
  const blockLines: string[] = [];
  let i = startIndex;
  let baseIndent: number | null = null;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0) {
      blockLines.push("");
      i += 1;
      continue;
    }
    const indent = countIndent(line);
    if (indent === 0) break;
    baseIndent ??= indent;
    if (indent < baseIndent) break;
    blockLines.push(line.slice(baseIndent));
    i += 1;
  }

  let trailingEmpty = 0;
  while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
    blockLines.pop();
    trailingEmpty += 1;
  }

  let content: string;
  if (style === "|") {
    content = blockLines.join("\n");
  } else {
    const parts: string[] = [];
    for (let idx = 0; idx < blockLines.length; idx += 1) {
      const line = blockLines[idx];
      if (line === "") {
        parts.push("\n");
        continue;
      }
      const prev = idx > 0 ? blockLines[idx - 1] : undefined;
      const moreIndented = line.startsWith(" ") || line.startsWith("\t");
      const prevMoreIndented =
        prev !== undefined && (prev.startsWith(" ") || prev.startsWith("\t"));
      if (parts.length === 0 || prev === "") {
        parts.push(line);
      } else if (moreIndented || prevMoreIndented) {
        parts.push(`\n${line}`);
      } else {
        parts.push(` ${line}`);
      }
    }
    content = parts.join("");
  }

  if (chomp === "+") {
    content += "\n".repeat(trailingEmpty + (blockLines.length > 0 ? 1 : 0));
  } else if (chomp === "" && blockLines.length > 0) {
    content += "\n";
  }

  return { value: content, nextIndex: i };
}

function collectNestedBlock(
  lines: readonly string[],
  startIndex: number,
): { value: Record<string, string> | string[]; nextIndex: number } {
  const listItems: string[] = [];
  const mapEntries: Record<string, string> = {};
  let mode: "list" | "map" | null = null;
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) {
      i += 1;
      continue;
    }
    const indent = countIndent(line);
    if (indent === 0) break;

    const trimmed = line.trim();
    if (trimmed.startsWith("- ") || trimmed === "-") {
      if (mode === "map") {
        throw new Error(
          `Mixed sequence and mapping under frontmatter block: ${line}`,
        );
      }
      mode = "list";
      const item = parseYamlScalar(trimmed.slice(1));
      if (item.length > 0) listItems.push(item);
      i += 1;
      continue;
    }

    const kvMatch = /^([^:\s][^:]*?)[ \t]*:(.*)$/.exec(trimmed);
    if (kvMatch === null) {
      throw new Error(`Malformed indented line in frontmatter: ${line}`);
    }
    if (mode === "list") {
      throw new Error(
        `Mixed mapping and sequence under frontmatter block: ${line}`,
      );
    }
    mode = "map";
    const nestedKey = parseYamlScalar(kvMatch[1]);
    const nestedRaw = kvMatch[2].trim();
    const blockMatch = BLOCK_SCALAR_HEADER.exec(nestedRaw);
    if (blockMatch !== null) {
      const scalar = collectBlockScalar(
        lines,
        i + 1,
        blockMatch[1] as "|" | ">",
        (blockMatch[2] || "") as "" | "-" | "+",
      );
      mapEntries[nestedKey] = scalar.value.trimEnd();
      i = scalar.nextIndex;
    } else {
      mapEntries[nestedKey] = parseYamlScalar(nestedRaw);
      i += 1;
    }
  }

  return {
    value: mode === "list" ? listItems : mapEntries,
    nextIndex: i,
  };
}

/**
 * Split a `SKILL.md` file into its parsed YAML frontmatter record and Markdown body.
 *
 * Uses a focused, zero-dependency parser designed around the `agentskills.io`
 * frontmatter schema, including lenient handling of unquoted colons in scalar
 * values (such as `description`).
 *
 * @param markdown - Raw `SKILL.md` file contents.
 * @returns Parsed frontmatter key/value map and the trimmed Markdown body.
 * @throws If the opening or closing `---` delimiter is missing or YAML syntax is invalid.
 */
export function parseFrontmatter(markdown: string): RawFrontmatterResult {
  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  if (lines.length === 0 || !FRONTMATTER_OPEN.test(lines[0])) {
    throw new Error(
      "SKILL.md must begin with a YAML frontmatter block (`---`).",
    );
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (FRONTMATTER_CLOSE.test(lines[i])) {
      closeIndex = i;
      break;
    }
  }

  if (closeIndex === -1) {
    throw new Error(
      "SKILL.md frontmatter is missing a closing `---` delimiter.",
    );
  }

  const frontmatterLines = lines.slice(1, closeIndex);
  const data: Record<string, unknown> = {};

  let i = 0;
  while (i < frontmatterLines.length) {
    const line = frontmatterLines[i];
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) {
      i += 1;
      continue;
    }
    if (countIndent(line) > 0) {
      throw new Error(
        `Unexpected indentation in SKILL.md frontmatter: ${line}`,
      );
    }

    const match = TOP_LEVEL_KEY.exec(line);
    if (match === null) {
      throw new Error(`Malformed line in SKILL.md frontmatter: ${line}`);
    }

    const key = match[1];
    const rest = match[2].trim();

    if (rest.length === 0) {
      const nested = collectNestedBlock(frontmatterLines, i + 1);
      data[key] = nested.value;
      i = nested.nextIndex;
      continue;
    }

    const blockMatch = BLOCK_SCALAR_HEADER.exec(rest);
    if (blockMatch !== null) {
      const scalar = collectBlockScalar(
        frontmatterLines,
        i + 1,
        blockMatch[1] as "|" | ">",
        (blockMatch[2] || "") as "" | "-" | "+",
      );
      data[key] = scalar.value;
      i = scalar.nextIndex;
      continue;
    }

    if (rest.startsWith("[")) {
      data[key] = parseYamlFlowArray(rest);
      i += 1;
      continue;
    }

    data[key] = parseYamlScalar(rest);
    i += 1;
  }

  const body = lines
    .slice(closeIndex + 1)
    .join("\n")
    .trim();

  return { data, body };
}

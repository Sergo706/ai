export function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function extractMarkdownTitle(text: string): string | null {
  let body = stripUtf8Bom(text);

  const frontmatterMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body);
  if (frontmatterMatch) {
    const frontmatter = frontmatterMatch[1];
    const titleLine = /^title:\s*(.+)$/m.exec(frontmatter);
    if (titleLine) {
      const rawTitle = titleLine[1].trim();
      const unquoted =
        (rawTitle.startsWith('"') && rawTitle.endsWith('"')) ||
        (rawTitle.startsWith("'") && rawTitle.endsWith("'"))
          ? rawTitle.slice(1, -1).trim()
          : rawTitle;
      if (unquoted.length > 0) return unquoted;
    }
    body = body.slice(frontmatterMatch[0].length);
  }

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (!h1) return null;
    const title = h1[1].replace(/\s+#+\s*$/, "").trim();
    return title.length > 0 ? title : null;
  }

  return null;
}

export function sliceToMaxCharacters(
  text: string,
  maxCharacters: number,
): { content: string; truncated: boolean } {
  if (!Number.isFinite(maxCharacters) || text.length <= maxCharacters) {
    return { content: text, truncated: false };
  }
  let end = Math.max(0, Math.floor(maxCharacters));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return { content: text.slice(0, end), truncated: true };
}

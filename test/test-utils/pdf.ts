/**
 * Split the Markdown returned by `readPdf` into one string per page.
 *
 * @param markdown - Output of `readPdf({ fileBuffer })`.
 * @returns Page texts in order, with the `--- Page N ---` markers removed.
 */
export function splitPdfPages(markdown: string): string[] {
  const pages: string[] = [];
  const marker = /--- Page \d+ ---/g;
  let match = marker.exec(markdown);

  while (match) {
    const start = match.index + match[0].length;
    const next = marker.exec(markdown);
    pages.push(
      markdown.slice(start, next ? next.index : markdown.length).trim(),
    );
    match = next;
  }

  return pages;
}

/**
 * Build numbered, fixed-width code lines: `line000`, `line001`, …
 *
 * The zero padding keeps every token unique when a test searches text that
 * `readPdf` extracted from a rendered page.
 */
export function numberedCodeLines(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => "line" + String(index).padStart(3, "0"),
  );
}

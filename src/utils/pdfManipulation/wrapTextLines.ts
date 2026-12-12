import type { TextMeasurer } from "./types";

/**
 * Wrap text into lines no wider than `maxWidth`, using the font's metrics.
 *
 * Existing newlines are preserved as paragraph breaks. A single word wider
 * than the column is hard-broken by character so it cannot overflow.
 *
 * @param text - The text to wrap.
 * @param font - A `pdf-lib` font (or any object with `widthOfTextAtSize`).
 * @param size - Font size in points.
 * @param maxWidth - Maximum line width in points.
 * @returns One string per visual line.
 */
export function wrapTextLines(
  text: string,
  font: TextMeasurer,
  size: number,
  maxWidth: number,
): string[] {
  if (!(maxWidth > 0)) return [text];

  const lines: string[] = [];

  for (const paragraph of text.split(/\r?\n/)) {
    if (paragraph.trim().length === 0) {
      lines.push("");
      continue;
    }

    let line = "";

    for (const word of paragraph.split(/\s+/)) {
      if (word.length === 0) continue;

      const candidate = line.length === 0 ? word : `${line} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }

      if (line.length > 0) {
        lines.push(line);
        line = "";
      }

      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        line = word;
        continue;
      }

      // A single word wider than the column: hard-break it by character.
      let chunk = "";
      for (const char of word) {
        const next = chunk + char;
        if (font.widthOfTextAtSize(next, size) <= maxWidth) {
          chunk = next;
        } else {
          if (chunk.length > 0) lines.push(chunk);
          chunk = char;
        }
      }
      line = chunk;
    }

    if (line.length > 0) lines.push(line);
  }

  return lines.length > 0 ? lines : [""];
}

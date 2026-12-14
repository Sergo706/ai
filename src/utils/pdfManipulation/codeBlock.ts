import type { PdfCodeSegment, PdfPageItem, TextMeasurer } from "./types";

/** The regular and bold faces used to lay out a code block. */
export interface CodeBlockFonts {
  regular: TextMeasurer;
  bold: TextMeasurer;
}

/** One styled segment on a visual code line. */
export interface MeasuredCodeSegment {
  /** Text in this segment. */
  text: string;
  /** Measured width in points. */
  width: number;
  /** Per-segment colour; `undefined` means inherit the item colour. */
  colorRgb?: [number, number, number];
  /** Whether the segment uses the bold face. */
  bold: boolean;
  /** Optional link target for this segment. */
  link?: string;
}

/** One visual line of a code block. */
export interface MeasuredCodeLine {
  /** Concatenated text of all segments. */
  text: string;
  /** Total measured width in points. */
  width: number;
  /** Styled segments in drawing order. */
  segments: MeasuredCodeSegment[];
}

/** A code block after layout, with the rectangle that contains it. */
export interface MeasuredCodeBlock {
  /** Visual lines after wrapping, including their styled segments. */
  lines: MeasuredCodeLine[];
  /** Left edge of the background in points. */
  x: number;
  /** Total background width in points, including padding. */
  width: number;
  /** Bottom edge of the background in points. */
  bottom: number;
  /** Top edge of the background in points. */
  top: number;
  /** Total background height in points. */
  height: number;
  /** Font size used for the code. */
  size: number;
  /** Baseline distance between lines. */
  lineHeight: number;
  /** Padding between the text and the background. */
  padding: number;
}

function sameColor(
  a: [number, number, number] | undefined,
  b: [number, number, number] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/**
 * Lay styled segments into visual lines without touching their spacing.
 *
 * Every character is measured with the face that will draw it, so bold and
 * regular segments wrap at the same boundary the renderer uses. Leading spaces,
 * repeated spaces and blank lines are preserved. A single character wider than
 * `maxWidth` is kept on its own line rather than dropped.
 */
function layoutSegments(
  segments: readonly PdfCodeSegment[],
  fonts: CodeBlockFonts,
  size: number,
  maxWidth: number,
): MeasuredCodeLine[] {
  const lines: MeasuredCodeLine[] = [];
  let current: MeasuredCodeLine = { text: "", width: 0, segments: [] };

  const pushLine = (): void => {
    lines.push(current);
    current = { text: "", width: 0, segments: [] };
  };

  for (const segment of segments) {
    const bold = segment.bold === true;
    const font = bold ? fonts.bold : fonts.regular;

    for (const char of segment.text) {
      if (char === "\n") {
        pushLine();
        continue;
      }

      const width = font.widthOfTextAtSize(char, size);
      if (current.width > 0 && current.width + width > maxWidth) pushLine();

      const last = current.segments.at(-1);
      if (
        last?.bold === bold &&
        last.link === segment.link &&
        sameColor(last.colorRgb, segment.colorRgb)
      ) {
        last.text += char;
        last.width += width;
      } else {
        current.segments.push({
          text: char,
          width,
          colorRgb: segment.colorRgb,
          bold,
          link: segment.link,
        });
      }

      current.text += char;
      current.width += width;
    }
  }

  pushLine();
  return lines;
}

/**
 * Lay out a code block and measure the background that must contain it.
 *
 * When `item.segments` is present, each segment supplies its own text, colour,
 * weight and optional link; the renderer lays them out and never asks the
 * caller for coordinates. When `segments` is omitted, `item.text` is used as
 * one unstyled segment.
 *
 * The background is derived from the resulting lines, never supplied by the
 * caller. That is what keeps the last line from spilling out of the dark
 * rectangle and becoming invisible light-on-white text.
 *
 * `item.y` is the baseline of the first line. The box grows upward by the
 * ascent and padding, and downward by every remaining line, the descent, and
 * the padding.
 *
 * @param item - A `type: "code"` page item with a positive `maxWidth`.
 * @param fonts - Regular and bold faces used to measure the segments.
 * @returns The laid-out lines and the background rectangle in PDF coordinates.
 * @throws If `maxWidth` is missing or non-positive.
 */
export function measureCodeBlock(
  item: Pick<
    PdfPageItem,
    | "x"
    | "y"
    | "maxWidth"
    | "size"
    | "lineHeight"
    | "backgroundPadding"
    | "text"
    | "segments"
  >,
  fonts: CodeBlockFonts,
): MeasuredCodeBlock {
  if (item.maxWidth === undefined || item.maxWidth <= 0) {
    throw new Error("Invalid code item: maxWidth is required.");
  }

  const size = item.size ?? 9;
  const lineHeight = item.lineHeight ?? size * 1.35;
  const padding = item.backgroundPadding ?? 8;
  const segments: readonly PdfCodeSegment[] =
    item.segments !== undefined && item.segments.length > 0
      ? item.segments
      : [{ text: item.text ?? "" }];
  const lines = layoutSegments(segments, fonts, size, item.maxWidth);
  const width = item.maxWidth + padding * 2;
  const top = item.y + size * 0.75 + padding;
  const bottom =
    item.y - Math.max(0, lines.length - 1) * lineHeight - size * 0.25 - padding;

  return {
    lines,
    x: item.x,
    width,
    bottom,
    top,
    height: top - bottom,
    size,
    lineHeight,
    padding,
  };
}

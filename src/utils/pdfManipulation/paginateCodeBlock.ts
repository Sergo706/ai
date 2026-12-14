import {
  measureCodeBlock,
  type CodeBlockFonts,
  type MeasuredCodeLine,
} from "./codeBlock";
import type {
  CreateOrModifyPdfParams,
  PdfCodeSegment,
  PdfPageItem,
} from "./types";

/** One page-sized chunk of a code block. */
export interface CodeBlockPageChunk {
  /** Visual lines in this chunk, with their styled segments. */
  lines: MeasuredCodeLine[];
  /** Segments ready to pass to a `type: "code"` page item. */
  segments: PdfCodeSegment[];
  /** Number of visual lines. */
  lineCount: number;
  /** Height of the code item in points, including padding. */
  height: number;
  /** True when this chunk continues a block from the previous page. */
  continued: boolean;
}

/** Result of {@link paginateCodeBlock}. */
export interface PaginatedCodeBlock {
  /** Ordered chunks. Each chunk is one `type: "code"` item. */
  chunks: CodeBlockPageChunk[];
  /**
   * True when the first chunk does not fit the remaining space and the caller
   * should start a new page before placing it.
   */
  startOnNewPage: boolean;
}

/** Arguments for {@link paginateCodeBlock}. */
export interface PaginateCodeBlockOptions {
  /** The code item to lay out. Only its code/layout fields are read. */
  item: Pick<
    PdfPageItem,
    | "text"
    | "segments"
    | "maxWidth"
    | "size"
    | "lineHeight"
    | "backgroundPadding"
    | "font"
  >;
  /** Regular and bold faces used to measure and wrap the code. */
  fonts: CodeBlockFonts;
  /** Usable height remaining on the current page. */
  firstPageHeight: number;
  /** Usable height on every subsequent page. */
  pageHeight: number;
  /**
   * Minimum lines that must fit on the current page before it is used. When
   * fewer fit, `startOnNewPage` is true and the first page is skipped.
   *
   * @default 3
   */
  minFirstPageLines?: number;
}

function toCodeSegments(lines: readonly MeasuredCodeLine[]): PdfCodeSegment[] {
  const segments: PdfCodeSegment[] = [];

  lines.forEach((line, index) => {
    if (index > 0) segments.push({ text: "\n" });
    if (line.segments.length === 0) {
      segments.push({ text: "" });
      return;
    }

    for (const segment of line.segments) {
      segments.push({
        text: segment.text,
        ...(segment.colorRgb === undefined
          ? {}
          : { colorRgb: segment.colorRgb }),
        ...(segment.bold ? { bold: true } : {}),
        ...(segment.link === undefined ? {} : { link: segment.link }),
      });
    }
  });

  return segments;
}

/**
 * Split a code block into page-sized chunks without rendering it.
 *
 * The helper is opt-in: `createPdf` still draws one `code` item on one page.
 * Callers that own pagination use this to move a block that fits on a page as
 * a whole, or to split a longer block at page boundaries and label the
 * continuation chunks.
 *
 * The function reads the same wrapping and metrics as `measureCodeBlock`, so a
 * chunk's `height` and `lineCount` match what `createPdf` will draw.
 *
 * @param options - Code item, fonts, available heights and split policy.
 * @returns Page-sized chunks and whether the first one needs a new page.
 * @throws If `maxWidth` is missing or the page height cannot fit one line.
 * @example
 * ```ts
 * const paginated = paginateCodeBlock({
 *   item: codeItem,
 *   fonts: { regular, bold },
 *   firstPageHeight: y - bottom,
 *   pageHeight: pageTop - bottom,
 * });
 * if (paginated.startOnNewPage) newPage();
 * for (const chunk of paginated.chunks) {
 *   if (chunk.continued) newPage();
 *   page.items.push({
 *     type: "code",
 *     x: 40,
 *     y: y - size * 0.75 - padding,
 *     maxWidth: 515,
 *     segments: chunk.segments,
 *   });
 *   y -= chunk.height;
 * }
 * ```
 */
export function paginateCodeBlock(
  options: PaginateCodeBlockOptions,
): PaginatedCodeBlock {
  const block = measureCodeBlock(
    { ...options.item, x: 0, y: 0 },
    options.fonts,
  );
  const { size, lineHeight, padding } = block;
  const oneLineHeight = size + padding * 2;

  if (!(options.pageHeight >= oneLineHeight)) {
    throw new Error(
      "pageHeight is too small for one line of code (size + 2 * padding).",
    );
  }

  const linesThatFit = (height: number): number =>
    Math.max(1, Math.floor((height - size - padding * 2) / lineHeight) + 1);

  const chunkHeight = (lineCount: number): number =>
    (lineCount - 1) * lineHeight + size + padding * 2;

  const makeChunk = (
    lines: MeasuredCodeLine[],
    continued: boolean,
  ): CodeBlockPageChunk => ({
    lines,
    segments: toCodeSegments(lines),
    lineCount: lines.length,
    height: chunkHeight(lines.length),
    continued,
  });

  const totalLines = block.lines.length;

  if (block.height <= options.firstPageHeight) {
    return {
      chunks: [makeChunk(block.lines, false)],
      startOnNewPage: false,
    };
  }

  const minFirstPageLines = Math.max(1, options.minFirstPageLines ?? 3);
  const firstPageLines = linesThatFit(options.firstPageHeight);
  const startOnNewPage =
    options.firstPageHeight < oneLineHeight ||
    firstPageLines < minFirstPageLines;

  const chunks: CodeBlockPageChunk[] = [];
  let index = 0;

  if (!startOnNewPage) {
    const take = Math.min(firstPageLines, totalLines);
    chunks.push(makeChunk(block.lines.slice(0, take), false));
    index = take;
  }

  const perPage = linesThatFit(options.pageHeight);
  while (index < totalLines) {
    const take = Math.min(perPage, totalLines - index);
    const lines = block.lines.slice(index, index + take);
    chunks.push(makeChunk(lines, index > 0));
    index += take;
  }

  return { chunks, startOnNewPage };
}

const DEFAULT_CODE_TOP_MARGIN = 56;
const DEFAULT_CODE_BOTTOM_MARGIN = 48;

export function codePaginationMargins(
  option: CreateOrModifyPdfParams["paginateCode"],
): { topMargin: number; bottomMargin: number } | undefined {
  if (option === undefined || option === false) return undefined;
  if (option === true) {
    return {
      topMargin: DEFAULT_CODE_TOP_MARGIN,
      bottomMargin: DEFAULT_CODE_BOTTOM_MARGIN,
    };
  }

  return {
    topMargin: option.topMargin ?? DEFAULT_CODE_TOP_MARGIN,
    bottomMargin: option.bottomMargin ?? DEFAULT_CODE_BOTTOM_MARGIN,
  };
}

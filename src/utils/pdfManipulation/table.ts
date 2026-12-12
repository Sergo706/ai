import type { PDFFont, PDFPage, RGB } from "pdf-lib";
import type { MeasuredTextBox } from "./layoutWarnings";
import { measureTextBox } from "./layoutWarnings";
import type { PdfFontName, PdfPageItem } from "./types";
import { wrapTextLines } from "./wrapTextLines";

/**
 * The bold counterpart of a text font.
 *
 * Every family has one: DejaVu, Helvetica, Times and Courier each ship a bold
 * face. Asking for a bold font already returns it unchanged.
 */
export function boldFontFor(font: PdfFontName): PdfFontName {
  switch (font) {
    case "DejaVu":
    case "DejaVuBold":
      return "DejaVuBold";
    case "Helvetica":
    case "HelveticaBold":
      return "HelveticaBold";
    case "TimesRoman":
    case "TimesRomanBold":
      return "TimesRomanBold";
    case "Courier":
    case "CourierBold":
      return "CourierBold";
  }
}

/** Everything {@link drawTable} needs from its caller. */
export interface DrawTableOptions {
  page: PDFPage;
  pageNumber: number;
  item: PdfPageItem;
  fonts: Record<PdfFontName, PDFFont>;
  color?: RGB;
  /** Measured boxes are appended so the caller can report overlaps. */
  boxes: MeasuredTextBox[];
}

/**
 * Draw a `type: "table"` item.
 *
 * Each cell is wrapped to its own column width, the row height follows the
 * tallest cell, and rows flow downward from `item.y`. A table whose columns
 * are missing or not positive is rejected instead of drawn broken.
 */
export function drawTable({
  page,
  pageNumber,
  item,
  fonts,
  color,
  boxes,
}: DrawTableOptions): void {
  const { columns, rows } = item;

  if (!columns) {
    throw new Error("Invalid table item: columns and rows are required.");
  }
  if (columns.length === 0) {
    throw new Error("Invalid table item: at least one column is required.");
  }
  if (!rows) {
    throw new Error("Invalid table item: columns and rows are required.");
  }
  if (rows.length === 0) {
    throw new Error("Invalid table item: at least one row is required.");
  }
  if (columns.some((column) => !(column.width > 0))) {
    throw new Error("Invalid table item: every column needs a positive width.");
  }

  const size = item.size ?? 9;
  const lineHeight = item.lineHeight ?? size * 1.2;
  const rowGap = item.rowGap ?? 4;
  const columnGap = item.columnGap ?? 0;
  const fontName = item.font ?? "DejaVu";
  const font = fonts[fontName];
  const headerFont = fonts[boldFontFor(fontName)];

  const columnX: number[] = [];
  let cursor = item.x;
  for (const column of columns) {
    columnX.push(cursor);
    cursor += column.width + columnGap;
  }

  let baseline = item.y;

  rows.forEach((row, rowIndex) => {
    const activeFont =
      item.headerRow === true && rowIndex === 0 ? headerFont : font;
    const cellLines = columns.map((column, columnIndex) =>
      wrapTextLines(row[columnIndex] ?? "", activeFont, size, column.width),
    );
    const rowLineCount = Math.max(1, ...cellLines.map((lines) => lines.length));

    cellLines.forEach((lines, columnIndex) => {
      const column = columns[columnIndex];
      const align = column.align ?? "left";

      lines.forEach((line, lineIndex) => {
        if (line.length === 0) return;

        const width = activeFont.widthOfTextAtSize(line, size);
        const offset =
          align === "center"
            ? (column.width - width) / 2
            : align === "right"
              ? column.width - width
              : 0;
        const x = columnX[columnIndex] + Math.max(0, offset);
        const y = baseline - lineIndex * lineHeight;

        page.drawText(line, {
          x,
          y,
          size,
          font: activeFont,
          color,
        });
        boxes.push(measureTextBox(pageNumber, line, x, y, width, size));
      });
    });

    baseline -= rowLineCount * lineHeight + rowGap;
  });
}

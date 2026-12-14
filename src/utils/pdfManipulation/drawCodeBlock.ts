import type { PDFFont, PDFPage, PDFString, RGB } from "pdf-lib";
import { measureCodeBlock } from "./codeBlock";
import { addLinkAnnotation } from "./link";
import {
  measureBoundsBox,
  measureTextBox,
  type MeasuredTextBox,
} from "./layoutWarnings";
import { boldFontFor } from "./table";
import type { PdfFontName, PdfPageItem } from "./types";

export interface CodeBlockDrawingContext {
  /** Embedded fonts for every supported family. */
  fonts: Record<PdfFontName, PDFFont>;
  /** Text boxes collected for the layout warnings. */
  boxes: MeasuredTextBox[];
  /** `rgb` from the loaded `pdf-lib` module. */
  rgb: (red: number, green: number, blue: number) => RGB;
  /** `PDFString` from the loaded `pdf-lib` module. */
  PDFString: typeof PDFString;
}

/**
 * Draw one `type: "code"` item on a page.
 *
 * Measures the block from its styled segments (or plain text), draws the
 * background that contains every line, records a text box per drawn segment for
 * overlap and out-of-bounds warnings, and adds a link annotation for the item
 * or for any segment that carries a `link`.
 *
 * @param page - Target page.
 * @param pageNumber - 1-based page number the warnings are attributed to.
 * @param item - The code item; its `x`, `maxWidth`, `font` and style fields are read.
 * @param baseline - Baseline of the first line, in PDF coordinates.
 * @param context - Embedded fonts, warning sink, and the loaded `pdf-lib` helpers.
 */
export function drawCodeBlock(
  page: PDFPage,
  pageNumber: number,
  item: PdfPageItem,
  baseline: number,
  context: CodeBlockDrawingContext,
): void {
  const { fonts, boxes, rgb, PDFString } = context;
  const fontName = item.font ?? "Courier";
  const font = fonts[fontName];
  const boldFont = fonts[boldFontFor(fontName)];
  const block = measureCodeBlock(
    { ...item, y: baseline },
    { regular: font, bold: boldFont },
  );
  const codeColor = item.colorRgb
    ? rgb(item.colorRgb[0], item.colorRgb[1], item.colorRgb[2])
    : undefined;
  const codeBorderColor = item.borderColorRgb
    ? rgb(
        item.borderColorRgb[0],
        item.borderColorRgb[1],
        item.borderColorRgb[2],
      )
    : undefined;

  boxes.push(
    measureBoundsBox(
      pageNumber,
      "code block",
      "code-background",
      block.x,
      block.bottom,
      block.x + block.width,
      block.top,
    ),
  );

  page.drawRectangle({
    x: block.x,
    y: block.bottom,
    width: block.width,
    height: block.height,
    color: item.backgroundColorRgb
      ? rgb(
          item.backgroundColorRgb[0],
          item.backgroundColorRgb[1],
          item.backgroundColorRgb[2],
        )
      : rgb(0.09, 0.13, 0.2),
    borderColor: codeBorderColor,
    borderWidth: item.borderWidth,
  });

  if (item.link) {
    addLinkAnnotation(
      page,
      item.link,
      [block.x, block.bottom, block.x + block.width, block.top],
      PDFString,
    );
  }

  block.lines.forEach((line, index) => {
    const y = baseline - index * block.lineHeight;
    let x = block.x + block.padding;

    for (const segment of line.segments) {
      if (segment.text.length > 0) {
        page.drawText(segment.text, {
          x,
          y,
          size: block.size,
          font: segment.bold ? boldFont : font,
          color: segment.colorRgb
            ? rgb(segment.colorRgb[0], segment.colorRgb[1], segment.colorRgb[2])
            : (codeColor ?? rgb(0.87, 0.89, 0.93)),
        });

        const box = measureTextBox(
          pageNumber,
          segment.text,
          x,
          y,
          segment.width,
          block.size,
        );
        boxes.push(box);
        if (segment.link) {
          addLinkAnnotation(
            page,
            segment.link,
            [box.left, box.bottom, box.right, box.top],
            PDFString,
          );
        }
      }

      x += segment.width;
    }
  });
}

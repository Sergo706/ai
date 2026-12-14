/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getRoot, resolvePath } from "@riavzon/utils/server";
import { measureCodeBlock } from "./codeBlock";
import { drawCodeBlock, type CodeBlockDrawingContext } from "./drawCodeBlock";
import { addLinkAnnotation } from "./link";
import { codePaginationMargins, paginateCodeBlock } from "./paginateCodeBlock";
import { fontkit, pdfLib } from "./peer";
import {
  findBoundsWarnings,
  findLayoutWarnings,
  measureBoundsBox,
  measureTextBox,
  type MeasuredTextBox,
  type PageSize,
} from "./layoutWarnings";
import { drawTable, boldFontFor } from "./table";
import type {
  CreateOrModifyPdfParams,
  CreatePdfResult,
  PdfPageItem,
} from "./types";
import { wrapTextLines } from "./wrapTextLines";

type PDFDocument = import("pdf-lib").PDFDocument;

const PACKAGE_ROOT = getRoot(dirname(fileURLToPath(import.meta.url)));

function toExactBytes(bytes: Buffer): Uint8Array {
  const exact = new Uint8Array(bytes.length);
  exact.set(bytes);
  return exact;
}

/**
 * Create a PDF, or draw onto an existing one.
 *
 * Requires the optional `pdf-lib` and `@pdf-lib/fontkit` peers.
 *
 * @param params - Base document, metadata, and the page instructions to apply.
 * @returns The PDF three ways: `buffer`, `base64Data`, and the `mimeType`
 * (`application/pdf`) with the `filename` you passed in, plus any measured
 * text-box overlaps.
 * @throws If a page index is out of bounds or a page instruction is invalid.
 * @example
 * ```ts
 * const pdf = await createPdf({
 *   filename: "invoice.pdf",
 *   pages: [{ action: "add", items: [{ type: "text", x: 50, y: 800, text: "Invoice" }] }],
 * });
 * ```
 */
export async function createPdf(
  params: CreateOrModifyPdfParams,
): Promise<CreatePdfResult> {
  const {
    PDFDocument: PdfDocument,
    StandardFonts,
    PDFString,
    rgb,
  } = await pdfLib();
  const fontkitModule = await fontkit();

  let pdfDoc: PDFDocument;

  if (params.basePdfBase64) {
    pdfDoc = await PdfDocument.load(
      Buffer.from(params.basePdfBase64, "base64"),
    );
  } else {
    pdfDoc = await PdfDocument.create();
  }

  pdfDoc.registerFontkit(fontkitModule);

  const fontPath = (name: string) =>
    resolvePath(name, ["assets", "dist/assets"], [], PACKAGE_ROOT);
  const regular = await pdfDoc.embedFont(
    await readFile(fontPath("DejaVuSans.ttf")),
    { subset: true },
  );

  const bold = await pdfDoc.embedFont(
    await readFile(fontPath("DejaVuSans-Bold.ttf")),
    { subset: true },
  );

  const fonts = {
    Helvetica: await pdfDoc.embedFont(StandardFonts.Helvetica),
    HelveticaBold: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
    TimesRoman: await pdfDoc.embedFont(StandardFonts.TimesRoman),
    TimesRomanBold: await pdfDoc.embedFont(StandardFonts.TimesRomanBold),
    Courier: await pdfDoc.embedFont(StandardFonts.Courier),
    CourierBold: await pdfDoc.embedFont(StandardFonts.CourierBold),
    DejaVu: regular,
    DejaVuBold: bold,
  };

  if (params.metadata) {
    if (params.metadata.title) pdfDoc.setTitle(params.metadata.title);
    if (params.metadata.author) pdfDoc.setAuthor(params.metadata.author);
    if (params.metadata.subject) pdfDoc.setSubject(params.metadata.subject);
    if (params.metadata.creator) pdfDoc.setCreator(params.metadata.creator);
    if (params.metadata.keywords) pdfDoc.setKeywords(params.metadata.keywords);
  }

  const boxes: MeasuredTextBox[] = [];
  const pageSizes = new Map<number, PageSize>();
  const codeDrawing: CodeBlockDrawingContext = { fonts, boxes, rgb, PDFString };
  const logicalPages = [...pdfDoc.getPages()];
  let nextBoxOrder = 0;

  for (const pageDef of params.pages) {
    let page;

    if (pageDef.action === "add") {
      const dims = pageDef.dimensions ?? [595.28, 841.89];
      page = pdfDoc.addPage(dims);
      logicalPages.push(page);
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    } else if (pageDef.action === "modify" && pageDef.pageIndex !== undefined) {
      page = logicalPages[pageDef.pageIndex];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (!page)
        throw new Error(`Page index ${pageDef.pageIndex} out of bounds.`);
    } else {
      throw new Error(
        "Invalid page instruction: must specify action 'add' or 'modify' (with pageIndex).",
      );
    }

    const pageNumber = pdfDoc.getPages().indexOf(page) + 1;

    pageSizes.set(pageNumber, page.getSize());

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!pageDef.items) continue;

    for (const item of pageDef.items) {
      const boxStart = boxes.length;
      const drawOrder = nextBoxOrder;
      nextBoxOrder += 1;
      const color = item.colorRgb
        ? rgb(item.colorRgb[0], item.colorRgb[1], item.colorRgb[2])
        : undefined;
      const borderColor = item.borderColorRgb
        ? rgb(
            item.borderColorRgb[0],
            item.borderColorRgb[1],
            item.borderColorRgb[2],
          )
        : undefined;

      if (item.type === "text" && item.text) {
        const size = item.size ?? 12;
        const font = fonts[item.font ?? "DejaVu"];
        const lineHeight = item.lineHeight ?? size * 1.2;
        const lines =
          item.maxWidth === undefined
            ? [item.text]
            : wrapTextLines(item.text, font, size, item.maxWidth);

        lines.forEach((line, index) => {
          const y = item.y - index * lineHeight;
          page.drawText(line, {
            x: item.x,
            y,
            size,
            font,
            color: color ?? rgb(0, 0, 0),
          });

          if (line.length > 0) {
            const box = measureTextBox(
              pageNumber,
              line,
              item.x,
              y,
              font.widthOfTextAtSize(line, size),
              size,
            );
            boxes.push(box);
            if (item.link) {
              addLinkAnnotation(
                page,
                item.link,
                [box.left, box.bottom, box.right, box.top],
                PDFString,
              );
            }
          }
        });
      } else if (
        item.type === "code" &&
        (item.text !== undefined || item.segments !== undefined)
      ) {
        const margins = codePaginationMargins(params.paginateCode);
        let drawnOnNewPages = false;

        if (margins) {
          const fontName = item.font ?? "Courier";
          const codeFonts = {
            regular: fonts[fontName],
            bold: fonts[boldFontFor(fontName)],
          };
          const { width, height } = page.getSize();
          const block = measureCodeBlock(item, codeFonts);
          const paginated = paginateCodeBlock({
            item,
            fonts: codeFonts,
            firstPageHeight: block.top - margins.bottomMargin,
            pageHeight: height - margins.topMargin - margins.bottomMargin,
          });

          if (paginated.chunks.length > 1 || paginated.startOnNewPage) {
            const continuationBaseline =
              height - margins.topMargin - block.size * 0.75 - block.padding;

            paginated.chunks.forEach((chunk, index) => {
              const chunkItem: PdfPageItem = {
                ...item,
                segments: chunk.segments,
              };

              if (index === 0 && !paginated.startOnNewPage) {
                drawCodeBlock(page, pageNumber, chunkItem, item.y, codeDrawing);
                return;
              }

              const continuation = pdfDoc.addPage([width, height]);
              const continuationNumber = pdfDoc.getPageCount();
              pageSizes.set(continuationNumber, continuation.getSize());
              drawCodeBlock(
                continuation,
                continuationNumber,
                chunkItem,
                continuationBaseline,
                codeDrawing,
              );
            });

            drawnOnNewPages = true;
          }
        }

        if (!drawnOnNewPages) {
          drawCodeBlock(page, pageNumber, item, item.y, codeDrawing);
        }
      } else if (item.type === "table") {
        drawTable({
          page,
          pageNumber,
          item,
          fonts,
          color,
          boxes,
        });
      } else if (
        item.type === "image" &&
        item.imageBase64 &&
        item.imageType &&
        item.width &&
        item.height
      ) {
        const imgBuffer = Buffer.from(item.imageBase64, "base64");
        const embeddedImg =
          item.imageType === "png"
            ? await pdfDoc.embedPng(imgBuffer)
            : await pdfDoc.embedJpg(toExactBytes(imgBuffer));
        page.drawImage(embeddedImg, {
          x: item.x,
          y: item.y,
          width: item.width,
          height: item.height,
        });
        boxes.push(
          measureBoundsBox(
            pageNumber,
            "image",
            "image",
            item.x,
            item.y,
            item.x + item.width,
            item.y + item.height,
          ),
        );
        if (item.link) {
          addLinkAnnotation(
            page,
            item.link,
            [item.x, item.y, item.x + item.width, item.y + item.height],
            PDFString,
          );
        }
      } else if (item.type === "rectangle" && item.width && item.height) {
        page.drawRectangle({
          x: item.x,
          y: item.y,
          width: item.width,
          height: item.height,
          color,
          borderColor,
          borderWidth: item.borderWidth,
        });

        if (color !== undefined) {
          boxes.push(
            measureBoundsBox(
              pageNumber,
              "rectangle",
              "rectangle-fill",
              item.x,
              item.y,
              item.x + item.width,
              item.y + item.height,
            ),
          );
        }

        const hasBorder =
          (color !== undefined && (item.borderWidth ?? 0) > 0) ||
          (color === undefined && borderColor !== undefined);

        if (hasBorder) {
          const left = item.x;
          const right = item.x + item.width;
          const bottom = item.y;
          const top = item.y + item.height;
          const border = Math.min(
            Math.max(item.borderWidth ?? 0, 1),
            item.width / 2,
            item.height / 2,
          );
          const pushBorder = (
            boxLeft: number,
            boxBottom: number,
            boxRight: number,
            boxTop: number,
          ): void => {
            if (boxRight > boxLeft && boxTop > boxBottom) {
              boxes.push(
                measureBoundsBox(
                  pageNumber,
                  "rectangle border",
                  "rectangle-border",
                  boxLeft,
                  boxBottom,
                  boxRight,
                  boxTop,
                ),
              );
            }
          };

          pushBorder(left, top - border, right, top);
          pushBorder(left, bottom, right, bottom + border);
          pushBorder(left, bottom + border, left + border, top - border);
          pushBorder(right - border, bottom + border, right, top - border);
        }

        if (item.link) {
          addLinkAnnotation(
            page,
            item.link,
            [item.x, item.y, item.x + item.width, item.y + item.height],
            PDFString,
          );
        }
      } else if (item.type === "svgPath" && item.path) {
        page.moveTo(item.x, item.y);
        page.drawSvgPath(item.path, {
          scale: item.scale,
          color,
          borderColor,
          borderWidth: item.borderWidth,
        });
      }

      for (let index = boxStart; index < boxes.length; index += 1) {
        boxes[index].order = drawOrder;
      }
    }
  }

  const warnings = [
    ...findLayoutWarnings(boxes),
    ...findBoundsWarnings(boxes, pageSizes),
  ];
  const pageCount = pdfDoc.getPageCount();
  const pdfBytes = await pdfDoc.save();
  const buffer = Buffer.from(pdfBytes);
  return {
    buffer,
    filename: params.filename,
    mimeType: "application/pdf",
    base64Data: buffer.toString("base64"),
    warnings,
    pageCount,
  };
}

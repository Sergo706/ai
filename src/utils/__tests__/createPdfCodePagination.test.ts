import { PDFDict, PDFDocument, PDFName, PDFString } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { numberedCodeLines, splitPdfPages } from "~~/test/test-utils/pdf";
import { createPdf, readPdf, type PdfCodeSegment } from "../pdfManipulation";

const A4: { width: number; height: number } = {
  width: 595.28,
  height: 841.89,
};

const codeItem = (lines: string[]) => ({
  type: "code" as const,
  x: 48,
  y: 700,
  maxWidth: 400,
  size: 9,
  lineHeight: 12,
  backgroundPadding: 8,
  text: lines.join("\n"),
});

describe("createPdf paginateCode", () => {
  it("continues an overflowing code block on new pages without warnings", async () => {
    const lines = numberedCodeLines(150);
    const result = await createPdf({
      paginateCode: true,
      pages: [{ action: "add", items: [codeItem(lines)] }],
    });

    expect(result.warnings).toEqual([]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(3);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages).toHaveLength(3);
    expect(pages[0]).toContain("line000");
    expect(pages[0]).toContain("line053");
    expect(pages[0]).not.toContain("line054");
    expect(pages[1]).toContain("line054");
    expect(pages[1]).toContain("line113");
    expect(pages[1]).not.toContain("line114");
    expect(pages[2]).toContain("line114");
    expect(pages[2]).toContain("line149");

    expect(pages.join("\n").match(/line\d{3}/g)).toEqual(lines);
  });

  it("starts on a new page when the current page has no room for the block", async () => {
    const lines = numberedCodeLines(80);
    const result = await createPdf({
      paginateCode: true,
      pages: [
        {
          action: "add",
          items: [
            { type: "text", x: 48, y: 800, size: 12, text: "cover" },
            { ...codeItem(lines), y: 60 },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(3);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages[0]).toContain("cover");
    expect(pages[0]).not.toContain("line000");
    expect(pages[1]).toContain("line000");
    expect(pages[1]).toContain("line059");
    expect(pages[1]).not.toContain("line060");
    expect(pages[2]).toContain("line060");
    expect(pages[2]).toContain("line079");
  });

  it("honours custom top and bottom margins", async () => {
    const lines = numberedCodeLines(80);
    const result = await createPdf({
      paginateCode: { topMargin: 100, bottomMargin: 100 },
      pages: [{ action: "add", items: [codeItem(lines)] }],
    });

    expect(result.warnings).toEqual([]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(2);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages[0]).toContain("line000");
    expect(pages[0]).toContain("line049");
    expect(pages[0]).not.toContain("line050");
    expect(pages[1]).toContain("line050");
    expect(pages[1]).toContain("line079");
  });

  it("keeps styled segments and links on continuation pages", async () => {
    const segments: PdfCodeSegment[] = [];

    for (let index = 0; index < 80; index += 1) {
      if (index > 0) segments.push({ text: "\n" });

      segments.push(
        index === 70
          ? {
              text: "linked",
              colorRgb: [0.4, 0.75, 0.95],
              bold: true,
              link: "https://example.com/continuation",
            }
          : { text: "line" + String(index).padStart(3, "0") },
      );
    }

    const result = await createPdf({
      paginateCode: true,
      pages: [
        {
          action: "add",
          items: [
            {
              type: "code",
              x: 48,
              y: 700,
              maxWidth: 400,
              size: 9,
              lineHeight: 12,
              segments,
            },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(2);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages[0]).not.toContain("linked");
    expect(pages[1]).toContain("linked");
    expect(pages[1]).toContain("line079");

    const urls: string[] = [];
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      for (let index = 0; index < annots.size(); index += 1) {
        const annot = annots.lookup(index, PDFDict);
        const action = annot.lookup(PDFName.of("A"), PDFDict);
        urls.push(action.lookup(PDFName.of("URI"), PDFString).decodeText());
      }
    }
    expect(urls).toEqual(["https://example.com/continuation"]);
  });

  it("uses the original page size for continuation pages", async () => {
    const lines = numberedCodeLines(60);
    const result = await createPdf({
      paginateCode: true,
      pages: [
        {
          action: "add",
          dimensions: [400, 400],
          items: [{ ...codeItem(lines), y: 360 }],
        },
      ],
    });

    expect(result.warnings).toEqual([]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(3);
    expect(
      doc.getPages().map((page) => {
        const { width, height } = page.getSize();
        return [width, height];
      }),
    ).toEqual([
      [400, 400],
      [400, 400],
      [400, 400],
    ]);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages[0]).toContain("line000");
    expect(pages[0]).toContain("line025");
    expect(pages[1]).toContain("line026");
    expect(pages[1]).toContain("line048");
    expect(pages[2]).toContain("line049");
    expect(pages[2]).toContain("line059");
  });

  it("continues code added to an existing page", async () => {
    const base = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 48, y: 800, text: "base" }],
        },
      ],
    });
    const lines = numberedCodeLines(150);

    const result = await createPdf({
      basePdfBase64: base.base64Data,
      paginateCode: true,
      pages: [{ action: "modify", pageIndex: 0, items: [codeItem(lines)] }],
    });

    expect(result.warnings).toEqual([]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getPage(0).getSize()).toEqual(A4);
    expect(doc.getPage(1).getSize()).toEqual(A4);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages[0]).toContain("base");
    expect(pages[0]).toContain("line000");
    expect(pages[1]).toContain("line054");
    expect(pages[2]).toContain("line114");
  });

  it("does not paginate when the option is false", async () => {
    const lines = numberedCodeLines(150);
    const result = await createPdf({
      paginateCode: false,
      pages: [{ action: "add", items: [codeItem(lines)] }],
    });

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          page: 1,
          kind: "out-of-bounds",
          message: expect.stringContaining("bottom page edge"),
        }),
      ]),
    );

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(1);
  });

  it("keeps logical page indices stable when continuation pages are inserted", async () => {
    const lines = numberedCodeLines(150);
    const result = await createPdf({
      paginateCode: true,
      pages: [
        { action: "add", items: [codeItem(lines)] },
        {
          action: "add",
          items: [{ type: "text", x: 48, y: 700, text: "second" }],
        },
        {
          action: "modify",
          pageIndex: 1,
          items: [
            { type: "text", x: 48, y: 600, text: "modified" },
            { type: "text", x: 60, y: 600, text: "overlap" },
          ],
        },
      ],
    });

    // The modified page is logical index 1 but physical page 4, after the two
    // continuation pages. The warning proves the page number follows the
    // physical document, not the logical index.
    expect(result.warnings).toEqual([
      { page: 4, first: "modified", second: "overlap", x: 60, y: 600 },
    ]);

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(4);

    const pages = splitPdfPages(await readPdf({ fileBuffer: result.buffer }));
    expect(pages).toHaveLength(4);
    expect(pages[1]).not.toContain("modified");
    expect(pages[2]).not.toContain("modified");
    expect(pages[3]).toContain("second");
    expect(pages[3]).toContain("modified");
    expect(pages[3]).toContain("overlap");
  });
});

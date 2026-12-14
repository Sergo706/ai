import { describe, expect, it } from "vitest";
import { deflateSync } from "node:zlib";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFString,
} from "pdf-lib";

import * as pdfSurface from "../pdfManipulation";
import { measureCodeBlock } from "../pdfManipulation/codeBlock";
import { wrapTextLines } from "../pdfManipulation/wrapTextLines";

const { createPdf, readPdf } = pdfSurface;

/**
 * A minimal, valid 1x1 PNG.
 *
 * Hand-built so the test does not depend on a binary fixture: a real encoder
 * would be scenery, and `pdf-lib` only needs a decodable PNG to embed.
 */
function onePixelPng(): Buffer {
  const crcTable: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crcBytes = Buffer.alloc(4);
    crcBytes.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, crcBytes]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  // One scanline: a filter byte plus one RGB triple.
  const idat = deflateSync(Buffer.from([0x00, 0xff, 0x00, 0x00]));

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * A valid baseline JPEG produced by `pdf-lib` itself would need an encoder, so
 * this reuses a well-known 1x1 JPEG instead of inventing bytes.
 */
const ONE_PIXEL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
  "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA" +
  "AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

/** A deterministic measurer where every character is `width` points wide. */
const perChar = (width: number) => ({
  widthOfTextAtSize: (text: string) => text.length * width,
});

describe("createPdf", () => {
  it("creates a readable PDF with metadata and text", async () => {
    const result = await createPdf({
      filename: "hello.pdf",
      metadata: {
        title: "Quarterly",
        author: "Ada",
        subject: "numbers",
        creator: "tests",
        keywords: ["q1", "revenue"],
      },
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 40, y: 700, text: "Hello PDF", size: 18 }],
        },
      ],
    });

    expect(result.filename).toBe("hello.pdf");
    expect(result.mimeType).toBe("application/pdf");
    expect(result.pageCount).toBe(1);
    expect(result.buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(result.base64Data).toBe(result.buffer.toString("base64"));

    const text = await readPdf({ fileBuffer: result.buffer });
    expect(text).toContain("## PDF Metadata");
    expect(text).toContain("- Title: Quarterly");
    expect(text).toContain("- Author: Ada");
    expect(text).toContain("- Creator: tests");
    expect(text).toContain("- Producer: pdf-lib");
    expect(text).toContain("Hello PDF");
    expect(text).toContain("--- Page 1 ---");

    // `pdf-parse` does not surface Subject or Keywords in `getInfo()`, so the
    // write path is verified against the document itself.
    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getSubject()).toBe("numbers");
    // `pdf-lib` joins keyword arrays with a single space.
    expect(doc.getKeywords()).toBe("q1 revenue");
  });

  it("leaves metadata unset when the caller supplies none", async () => {
    const result = await createPdf({
      pages: [{ action: "add", items: [] }],
    });

    // No filename means the handler has to invent one.
    expect(result.filename).toBeUndefined();

    const text = await readPdf({ fileBuffer: result.buffer });
    expect(text).toContain("- Title: N/A");
    expect(text).toContain("- Author: N/A");
  });

  it("honours explicit page dimensions", async () => {
    const result = await createPdf({
      pages: [
        { action: "add", dimensions: [200, 100], items: [] },
        { action: "add", items: [] },
      ],
    });

    const text = await readPdf({ fileBuffer: result.buffer });
    expect(text).toContain("- Total Pages: 2");
    expect(text).toContain("--- Page 1 ---");
    expect(text).toContain("--- Page 2 ---");
  });

  it("defaults the page size to A4", async () => {
    const result = await createPdf({ pages: [{ action: "add", items: [] }] });
    const doc = await PDFDocument.load(result.buffer);
    const size = doc.getPage(0).getSize();
    expect(size.width).toBeCloseTo(595.28, 2);
    expect(size.height).toBeCloseTo(841.89, 2);
  });

  it("draws every supported item type", async () => {
    const result = await createPdf({
      filename: "shapes.pdf",
      pages: [
        {
          action: "add",
          items: [
            {
              type: "text",
              x: 30,
              y: 700,
              text: "Helvetica",
              size: 14,
              font: "Helvetica",
              colorRgb: [0.1, 0.2, 0.3],
            },
            {
              type: "text",
              x: 30,
              y: 660,
              text: "Bold",
              font: "HelveticaBold",
            },
            { type: "text", x: 30, y: 620, text: "Times", font: "TimesRoman" },
            { type: "text", x: 30, y: 580, text: "Courier", font: "Courier" },
            {
              type: "text",
              x: 30,
              y: 540,
              text: "DejaVuBold",
              font: "DejaVuBold",
            },
            {
              type: "rectangle",
              x: 30,
              y: 400,
              width: 120,
              height: 60,
              colorRgb: [1, 0, 0],
              borderColorRgb: [0, 0, 1],
              borderWidth: 2,
            },
            {
              type: "rectangle",
              x: 200,
              y: 400,
              width: 40,
              height: 40,
            },
            {
              type: "svgPath",
              x: 300,
              y: 400,
              path: "M 0 0 L 50 50 L 100 0 Z",
              scale: 1,
              colorRgb: [0, 0.5, 0],
            },
            { type: "svgPath", x: 300, y: 200, path: "M 0 0 L 10 10" },
            {
              type: "image",
              x: 400,
              y: 400,
              width: 32,
              height: 32,
              imageBase64: onePixelPng().toString("base64"),
              imageType: "png",
            },
            {
              type: "image",
              x: 450,
              y: 400,
              width: 16,
              height: 16,
              imageBase64: ONE_PIXEL_JPEG_BASE64,
              imageType: "jpg",
            },
          ],
        },
      ],
    });

    const doc = await PDFDocument.load(result.buffer);
    expect(doc.getPageCount()).toBe(1);
    expect(result.buffer.length).toBeGreaterThan(1_000);
  });

  it("skips an item that is missing the fields its type needs", async () => {
    // A model can send `{type:"text"}` with no text; that must not throw.
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            { type: "text", x: 10, y: 10 },
            { type: "rectangle", x: 10, y: 10 },
            { type: "svgPath", x: 10, y: 10 },
            { type: "image", x: 10, y: 10 },
          ],
        },
      ],
    });

    expect(result.buffer.length).toBeGreaterThan(500);
  });

  it("modifies an existing page from a base64 document", async () => {
    const first = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 20, y: 700, text: "Page one" }],
        },
      ],
    });

    const second = await createPdf({
      filename: "modified.pdf",
      basePdfBase64: first.base64Data,
      pages: [
        {
          action: "modify",
          pageIndex: 0,
          items: [{ type: "text", x: 20, y: 600, text: "Added later" }],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: second.buffer });
    expect(text).toContain("Page one");
    expect(text).toContain("Added later");
    expect(text).toContain("- Total Pages: 1");
  });

  it("rejects a modify instruction whose page index is out of bounds", async () => {
    await expect(
      createPdf({
        pages: [{ action: "modify", pageIndex: 3, items: [] }],
      }),
    ).rejects.toThrow("Page index 3 out of bounds.");
  });

  it("rejects a modify instruction with no page index", async () => {
    await expect(
      createPdf({ pages: [{ action: "modify", items: [] }] }),
    ).rejects.toThrow(
      "Invalid page instruction: must specify action 'add' or 'modify' (with pageIndex).",
    );
  });

  it("continues when a page definition has no items array", async () => {
    // The schema defaults `items` to `[]`, but the library must survive a
    // caller that builds the params object by hand.
    const result = await createPdf({
      pages: [{ action: "add" }] as never,
    });
    expect(result.buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("wraps text at maxWidth instead of drawing one long line", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "text",
              x: 40,
              y: 700,
              size: 12,
              maxWidth: 80,
              text: "Alpha beta gamma delta epsilon",
            },
          ],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: result.buffer });
    // The sentence is wider than 80pt at 12pt, so it must occupy more than
    // one visual line.
    expect(text).not.toContain("Alpha beta gamma delta epsilon");
    expect(text.replace(/\s+/g, " ")).toContain(
      "Alpha beta gamma delta epsilon",
    );
  });

  it("renders a table with wrapping, alignment and a bold header", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "table",
              x: 40,
              y: 700,
              size: 9,
              columns: [{ width: 80 }, { width: 180, align: "right" }],
              rows: [
                ["NAME", "DETAIL"],
                ["Ada", "A long detail cell that wraps inside its column"],
                ["Grace", "Second row"],
              ],
              headerRow: true,
            },
          ],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: result.buffer });
    expect(text.replace(/\s+/g, " ")).toContain(
      "NAME DETAIL Ada A long detail cell that wraps inside its column Grace Second row",
    );
    expect(result.warnings).toEqual([]);
  });

  it("reports overlapping text boxes instead of shipping them silently", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            { type: "text", x: 40, y: 700, size: 12, text: "first block" },
            { type: "text", x: 60, y: 700, size: 12, text: "second block" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        first: "first block",
        second: "second block",
        x: 60,
        y: 700,
      },
    ]);
  });

  it("does not warn when text boxes are separated", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            { type: "text", x: 40, y: 700, size: 12, text: "left" },
            { type: "text", x: 300, y: 700, size: 12, text: "right" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([]);
  });

  it("sizes a code block background from the wrapped lines", async () => {
    const maxWidth = 220;
    const padding = 10;
    const size = 9;
    const lineHeight = 13;
    const y = 700;

    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "code",
              x: 48,
              y,
              maxWidth,
              size,
              lineHeight,
              backgroundPadding: padding,
              backgroundColorRgb: [0.1, 0.12, 0.16],
              text: "const a = 1;\nconst b = 2;\nconst c = 3;",
            },
          ],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: result.buffer });
    expect(text).toContain("const a = 1;");
    expect(text).toContain("const b = 2;");
    expect(text).toContain("const c = 3;");
    expect(result.warnings).toEqual([]);

    const block = measureCodeBlock(
      {
        x: 48,
        y,
        maxWidth,
        size,
        lineHeight,
        backgroundPadding: padding,
        text: "const a = 1;\nconst b = 2;\nconst c = 3;",
      },
      { regular: perChar(0), bold: perChar(0) },
    );

    expect(block.lines.map((line) => line.text)).toEqual([
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
    ]);
    expect(block).toMatchObject({
      x: 48,
      width: maxWidth + padding * 2,
      bottom: y - 2 * lineHeight - size * 0.25 - padding,
      top: y + size * 0.75 + padding,
      height: 2 * lineHeight + size + padding * 2,
      size,
      lineHeight,
      padding,
    });
  });

  it("preserves code indentation and blank lines when measuring", () => {
    const block = measureCodeBlock(
      {
        x: 48,
        y: 700,
        maxWidth: 200,
        size: 9,
        lineHeight: 12,
        backgroundPadding: 8,
        text: "  const a = 1;\n\n    return a;",
      },
      { regular: perChar(0), bold: perChar(0) },
    );

    expect(block.lines.map((line) => line.text)).toEqual([
      "  const a = 1;",
      "",
      "    return a;",
    ]);
  });

  it("warns when a code block is drawn below the page", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "code",
              x: 48,
              y: 50,
              maxWidth: 400,
              text: "one\ntwo\nthree\nfour\nfive\nsix",
            },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          page: 1,
          kind: "out-of-bounds",
          first: "six",
          message: expect.stringContaining("bottom page edge"),
        }),
      ]),
    );
  });

  it("warns when text is drawn past the page edge", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: -20, y: 700, text: "Off-page" }],
        },
      ],
    });

    expect(result.warnings).toEqual([
      expect.objectContaining({
        page: 1,
        kind: "out-of-bounds",
        first: "Off-page",
        message: "Text extends past the left page edge.",
      }),
    ]);
  });

  it("adds clickable link annotations for text, code segments, images and rectangles", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "text",
              x: 40,
              y: 700,
              size: 12,
              text: "Docs",
              link: "https://example.com/docs",
            },
            {
              type: "code",
              x: 40,
              y: 620,
              maxWidth: 300,
              segments: [
                { text: "see " },
                {
                  text: "docs",
                  colorRgb: [0.2, 0.8, 1],
                  link: "https://example.com/run",
                },
              ],
            },
            {
              type: "image",
              x: 400,
              y: 620,
              width: 16,
              height: 16,
              imageBase64: onePixelPng().toString("base64"),
              imageType: "png",
              link: "https://example.com/image",
            },
            {
              type: "rectangle",
              x: 40,
              y: 540,
              width: 120,
              height: 24,
              link: "https://example.com/box",
            },
          ],
        },
      ],
    });

    const doc = await PDFDocument.load(result.buffer);
    const annots = doc.getPage(0).node.Annots();
    if (!annots) throw new Error("Expected link annotations");
    expect(annots.size()).toBe(4);

    const urls: string[] = [];
    const rects: number[][] = [];
    for (let index = 0; index < annots.size(); index += 1) {
      const annot = annots.lookup(index, PDFDict);
      const action = annot.lookup(PDFName.of("A"), PDFDict);
      urls.push(action.lookup(PDFName.of("URI"), PDFString).decodeText());

      const rect = annot.lookup(PDFName.of("Rect"), PDFArray);
      rects.push([0, 1, 2, 3].map((i) => rect.lookup(i, PDFNumber).asNumber()));
    }

    expect(urls).toEqual([
      "https://example.com/docs",
      "https://example.com/run",
      "https://example.com/image",
      "https://example.com/box",
    ]);
    expect(rects[0][0]).toBe(40);
    expect(rects[0][1]).toBeCloseTo(697, 5);
    expect(rects[0][2]).toBeGreaterThan(40);
    expect(rects[0][3]).toBeCloseTo(709, 5);
    expect(rects[1][0]).toBeGreaterThan(40);
    expect(rects[1][1]).toBeLessThan(620);
    expect(rects[2]).toEqual([400, 620, 416, 636]);
    expect(rects[3]).toEqual([40, 540, 160, 564]);
  });

  it("adds one link annotation per wrapped text line", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "text",
              x: 40,
              y: 700,
              size: 12,
              maxWidth: 60,
              text: "Click here for the full documentation",
              link: "https://example.com/docs",
            },
          ],
        },
      ],
    });

    const doc = await PDFDocument.load(result.buffer);
    const annots = doc.getPage(0).node.Annots();
    if (!annots) throw new Error("Expected link annotations");
    expect(annots.size()).toBeGreaterThan(1);

    for (let index = 0; index < annots.size(); index += 1) {
      const annot = annots.lookup(index, PDFDict);
      const action = annot.lookup(PDFName.of("A"), PDFDict);
      expect(action.lookup(PDFName.of("URI"), PDFString).decodeText()).toBe(
        "https://example.com/docs",
      );
    }
  });

  it("rejects a table with no columns", async () => {
    await expect(
      createPdf({
        pages: [
          {
            action: "add",
            items: [{ type: "table", x: 40, y: 700, rows: [["A"]] }],
          },
        ],
      }),
    ).rejects.toThrow("Invalid table item: columns and rows are required.");
  });

  it("rejects an empty table column list", async () => {
    await expect(
      createPdf({
        pages: [
          {
            action: "add",
            items: [
              { type: "table", x: 40, y: 700, columns: [], rows: [["A"]] },
            ],
          },
        ],
      }),
    ).rejects.toThrow("Invalid table item: at least one column is required.");
  });

  it("rejects a table column with a non-positive width", async () => {
    await expect(
      createPdf({
        pages: [
          {
            action: "add",
            items: [
              {
                type: "table",
                x: 40,
                y: 700,
                columns: [{ width: 0 }],
                rows: [["A"]],
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(
      "Invalid table item: every column needs a positive width.",
    );
  });

  it("rejects a table with no rows", async () => {
    await expect(
      createPdf({
        pages: [
          {
            action: "add",
            items: [
              {
                type: "table",
                x: 40,
                y: 700,
                columns: [{ width: 100 }],
                rows: [],
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow("Invalid table item: at least one row is required.");
  });

  it("does not mix overlap warnings across pages", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 40, y: 700, size: 12, text: "page one" }],
        },
        {
          action: "add",
          items: [{ type: "text", x: 40, y: 700, size: 12, text: "page two" }],
        },
      ],
    });

    expect(result.warnings).toEqual([]);
  });

  it("reports the page number of a real overlap", async () => {
    const result = await createPdf({
      pages: [
        { action: "add", items: [] },
        {
          action: "add",
          items: [
            { type: "text", x: 40, y: 700, size: 12, text: "first" },
            { type: "text", x: 50, y: 700, size: 12, text: "second" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 2,
        first: "first",
        second: "second",
        x: 50,
        y: 700,
      },
    ]);
  });

  it("renders a Times Roman table header with its bold face", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "table",
              x: 40,
              y: 700,
              font: "TimesRoman",
              headerRow: true,
              columns: [{ width: 100 }, { width: 100 }],
              rows: [
                ["HEAD", "VALUE"],
                ["a", "1"],
              ],
            },
          ],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: result.buffer });
    expect(text.replace(/\s+/g, " ")).toContain("HEAD VALUE a 1");
    expect(result.warnings).toEqual([]);
  });
});

describe("public surface", () => {
  it("exports the drawing API and not the peer loaders", () => {
    expect(Object.keys(pdfSurface).sort()).toEqual(["createPdf", "readPdf"]);
  });
});

describe("wrapTextLines", () => {
  it("wraps words to the widest line that fits", () => {
    expect(wrapTextLines("one two three four", perChar(5), 10, 45)).toEqual([
      "one two",
      "three",
      "four",
    ]);
  });

  it("keeps paragraph breaks and blank lines", () => {
    expect(
      wrapTextLines("alpha beta\n\ngamma delta", perChar(5), 10, 55),
    ).toEqual(["alpha beta", "", "gamma delta"]);
  });

  it("hard-breaks a word wider than the column", () => {
    expect(wrapTextLines("abcdefghij", perChar(5), 10, 20)).toEqual([
      "abcd",
      "efgh",
      "ij",
    ]);
  });

  it("leaves text untouched when maxWidth is not positive", () => {
    expect(wrapTextLines("hello world", perChar(5), 10, 0)).toEqual([
      "hello world",
    ]);
  });
});

describe("measureCodeBlock", () => {
  const fonts = { regular: perChar(5), bold: perChar(6) };

  it("lays out styled segments with colors, bold and links", () => {
    const block = measureCodeBlock(
      {
        x: 48,
        y: 700,
        maxWidth: 400,
        size: 9,
        lineHeight: 12,
        backgroundPadding: 8,
        segments: [
          { text: "const ", colorRgb: [1, 0, 0] },
          {
            text: "answer",
            colorRgb: [0, 1, 0],
            bold: true,
            link: "https://example.com/answer",
          },
          { text: " = 42;", colorRgb: [0, 0, 1] },
        ],
      },
      fonts,
    );

    expect(block.lines).toHaveLength(1);
    expect(block.lines[0].text).toBe("const answer = 42;");
    expect(block.lines[0].segments).toEqual([
      {
        text: "const ",
        width: 30,
        colorRgb: [1, 0, 0],
        bold: false,
        link: undefined,
      },
      {
        text: "answer",
        width: 36,
        colorRgb: [0, 1, 0],
        bold: true,
        link: "https://example.com/answer",
      },
      {
        text: " = 42;",
        width: 30,
        colorRgb: [0, 0, 1],
        bold: false,
        link: undefined,
      },
    ]);
  });

  it("wraps segments at maxWidth without dropping characters", () => {
    const block = measureCodeBlock(
      {
        x: 0,
        y: 0,
        maxWidth: 30,
        size: 10,
        segments: [{ text: "abcdef" }, { text: "ghij", bold: true }],
      },
      fonts,
    );

    expect(block.lines.map((line) => line.text)).toEqual(["abcdef", "ghij"]);
    expect(block.lines[0].segments).toEqual([
      {
        text: "abcdef",
        width: 30,
        colorRgb: undefined,
        bold: false,
        link: undefined,
      },
    ]);
    expect(block.lines[1].segments).toEqual([
      {
        text: "ghij",
        width: 24,
        colorRgb: undefined,
        bold: true,
        link: undefined,
      },
    ]);
  });

  it("preserves indentation, repeated spaces and blank lines", () => {
    const block = measureCodeBlock(
      {
        x: 0,
        y: 0,
        maxWidth: 200,
        text: "  const  a = 1;\n\n    return  a;",
      },
      { regular: perChar(0), bold: perChar(0) },
    );

    expect(block.lines.map((line) => line.text)).toEqual([
      "  const  a = 1;",
      "",
      "    return  a;",
    ]);
  });

  it("uses segments instead of text when both are supplied", () => {
    const block = measureCodeBlock(
      {
        x: 0,
        y: 0,
        maxWidth: 200,
        text: "ignored",
        segments: [{ text: "segment" }],
      },
      { regular: perChar(0), bold: perChar(0) },
    );

    expect(block.lines[0].text).toBe("segment");
  });

  it("requires maxWidth", () => {
    expect(() =>
      measureCodeBlock(
        { x: 0, y: 0 },
        { regular: perChar(0), bold: perChar(0) },
      ),
    ).toThrow("Invalid code item: maxWidth is required.");
  });
});

describe("readPdf", () => {
  it("reports the metadata block when asked for it", async () => {
    const { buffer } = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 10, y: 10, text: "body" }],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: buffer, includeMetadata: true });
    expect(text.startsWith("## PDF Metadata\n")).toBe(true);
    expect(text).toContain("- Total Pages: 1");
    expect(text).toContain("## PDF Content");
  });

  it("omits the metadata block when asked to", async () => {
    const { buffer } = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 10, y: 10, text: "body" }],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: buffer, includeMetadata: false });
    // `pdf-parse` appends its own "-- 1 of 1 --" page footer, which is the only
    // thing beyond the page marker the reader adds.
    expect(text).toBe("## PDF Content\n\n--- Page 1 ---\nbody\n\n-- 1 of 1 --");
  });

  it("stops after maxPages", async () => {
    const { buffer } = await createPdf({
      pages: [
        { action: "add", items: [{ type: "text", x: 10, y: 10, text: "one" }] },
        { action: "add", items: [{ type: "text", x: 10, y: 10, text: "two" }] },
        {
          action: "add",
          items: [{ type: "text", x: 10, y: 10, text: "three" }],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: buffer, maxPages: 2 });
    expect(text).toContain("--- Page 1 ---");
    expect(text).toContain("--- Page 2 ---");
    expect(text).not.toContain("--- Page 3 ---");
    // `total` in the metadata still reports the real page count.
    expect(text).toContain("- Total Pages: 3");
  });

  it("reads every page when maxPages exceeds the document", async () => {
    const { buffer } = await createPdf({
      pages: [
        {
          action: "add",
          items: [{ type: "text", x: 10, y: 10, text: "solo" }],
        },
      ],
    });

    const text = await readPdf({ fileBuffer: buffer, maxPages: 99 });
    expect(text).toContain("--- Page 1 ---");
    expect(text).not.toContain("--- Page 2 ---");
  });

  it("wraps a parse failure with a readable message", async () => {
    await expect(
      readPdf({ fileBuffer: Buffer.from("this is not a pdf") }),
    ).rejects.toThrow(/^Failed to read PDF: /);
  });

  it("falls back to N/A for the fields pdf-lib does not stamp", async () => {
    // `pdf-lib` always writes Creator, Producer and both dates, so Title and
    // Author are the only `?? "N/A"` fallbacks reachable from a real document.
    // This pins that they fire, and that the stamped fields are reported rather
    // than blanked by the same code path.
    const doc = await PDFDocument.create();
    doc.addPage();
    const bare = Buffer.from(await doc.save());

    const text = await readPdf({ fileBuffer: bare });

    expect(text).toContain("- Title: N/A");
    expect(text).toContain("- Author: N/A");
    expect(text).toContain("- Creator: pdf-lib");
    expect(text).toContain("- Producer: pdf-lib");
    expect(text).toMatch(/- Creation Date: \w{3} \w{3} \d{2} \d{4}/);
    expect(text).toMatch(/- Modification Date: \w{3} \w{3} \d{2} \d{4}/);
    expect(text).toContain("- Total Pages: 1");
  });
});

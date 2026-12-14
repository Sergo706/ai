import { describe, expect, it } from "vitest";

import { paginateCodeBlock } from "../pdfManipulation/paginateCodeBlock";

const fonts = {
  regular: { widthOfTextAtSize: (text: string) => text.length * 5 },
  bold: { widthOfTextAtSize: (text: string) => text.length * 6 },
};

const lines = (count: number): string =>
  Array.from({ length: count }, (_, index) => "line " + String(index + 1)).join(
    "\n",
  );

const item = (text: string) => ({
  maxWidth: 200,
  size: 9,
  lineHeight: 12,
  backgroundPadding: 8,
  text,
});

describe("paginateCodeBlock", () => {
  it("keeps a block on the first page when it fits", () => {
    const result = paginateCodeBlock({
      item: item("one\ntwo\nthree"),
      fonts,
      firstPageHeight: 100,
      pageHeight: 100,
    });

    expect(result.startOnNewPage).toBe(false);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]).toMatchObject({
      lineCount: 3,
      continued: false,
      height: 2 * 12 + 9 + 8 * 2,
    });
    expect(
      result.chunks[0].segments.map((segment) => segment.text).join(""),
    ).toBe("one\ntwo\nthree");
  });

  it("moves a block that only fits on a fresh page, instead of splitting it", () => {
    const result = paginateCodeBlock({
      item: item(lines(6)),
      fonts,
      firstPageHeight: 30,
      pageHeight: 100,
    });

    expect(result.startOnNewPage).toBe(true);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]).toMatchObject({
      lineCount: 6,
      continued: false,
      height: 5 * 12 + 9 + 8 * 2,
    });
  });

  it("splits a block longer than a page into chunks and marks continuations", () => {
    const result = paginateCodeBlock({
      item: item(lines(10)),
      fonts,
      firstPageHeight: 61,
      pageHeight: 61,
    });

    expect(result.startOnNewPage).toBe(false);
    expect(result.chunks.map((chunk) => chunk.lineCount)).toEqual([4, 4, 2]);
    expect(result.chunks.map((chunk) => chunk.continued)).toEqual([
      false,
      true,
      true,
    ]);
    expect(result.chunks.map((chunk) => chunk.height)).toEqual([
      3 * 12 + 9 + 8 * 2,
      3 * 12 + 9 + 8 * 2,
      1 * 12 + 9 + 8 * 2,
    ]);

    const text = result.chunks
      .map((chunk) => chunk.segments.map((segment) => segment.text).join(""))
      .join("\n");
    expect(text).toBe(lines(10));
  });

  it("skips the current page when fewer than minFirstPageLines fit", () => {
    const result = paginateCodeBlock({
      item: item(lines(10)),
      fonts,
      firstPageHeight: 30,
      pageHeight: 61,
      minFirstPageLines: 3,
    });

    expect(result.startOnNewPage).toBe(true);
    expect(result.chunks.map((chunk) => chunk.lineCount)).toEqual([4, 4, 2]);
    expect(result.chunks[0].continued).toBe(false);
  });

  it("uses the current page when minFirstPageLines is low enough", () => {
    const result = paginateCodeBlock({
      item: item(lines(10)),
      fonts,
      firstPageHeight: 30,
      pageHeight: 61,
      minFirstPageLines: 1,
    });

    expect(result.startOnNewPage).toBe(false);
    expect(result.chunks.map((chunk) => chunk.lineCount)).toEqual([1, 4, 4, 1]);
    expect(result.chunks.map((chunk) => chunk.continued)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  it("keeps styled segments, bold runs and links", () => {
    const result = paginateCodeBlock({
      item: {
        maxWidth: 300,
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
      firstPageHeight: 100,
      pageHeight: 100,
    });

    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0].segments).toEqual([
      { text: "const ", colorRgb: [1, 0, 0] },
      {
        text: "answer",
        colorRgb: [0, 1, 0],
        bold: true,
        link: "https://example.com/answer",
      },
      { text: " = 42;", colorRgb: [0, 0, 1] },
    ]);
  });

  it("rejects a page height that cannot fit one code line", () => {
    expect(() =>
      paginateCodeBlock({
        item: item("one"),
        fonts,
        firstPageHeight: 100,
        pageHeight: 20,
      }),
    ).toThrow(
      "pageHeight is too small for one line of code (size + 2 * padding).",
    );
  });

  it("requires maxWidth", () => {
    expect(() =>
      paginateCodeBlock({
        item: {
          size: 9,
          lineHeight: 12,
          backgroundPadding: 8,
          text: "one",
        },
        fonts,
        firstPageHeight: 100,
        pageHeight: 100,
      }),
    ).toThrow("Invalid code item: maxWidth is required.");
  });
});

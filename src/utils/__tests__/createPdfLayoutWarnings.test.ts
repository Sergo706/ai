import { describe, expect, it } from "vitest";

import { PNG_BYTES } from "~~/test/test-utils/media";
import { createPdf } from "../pdfManipulation";

const PNG_BASE64 = PNG_BYTES.toString("base64");

describe("createPdf layout warnings for shapes and code panels", () => {
  it("warns when text overlaps an image", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "image",
              x: 40,
              y: 600,
              width: 100,
              height: 50,
              imageBase64: PNG_BASE64,
              imageType: "png",
            },
            { type: "text", x: 60, y: 620, size: 12, text: "caption" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      { page: 1, first: "image", second: "caption", x: 60, y: 600 },
    ]);
  });

  it("warns when text crosses a rectangle border", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "rectangle",
              x: 40,
              y: 500,
              width: 200,
              height: 100,
              borderColorRgb: [0.2, 0.2, 0.2],
              borderWidth: 2,
            },
            { type: "text", x: 41, y: 560, size: 12, text: "crossing" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        first: "rectangle border",
        second: "crossing",
        x: 41,
        y: 502,
      },
    ]);
  });

  it("warns when text crosses the default black border of a filled rectangle", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "rectangle",
              x: 40,
              y: 500,
              width: 200,
              height: 100,
              colorRgb: [0.9, 0.9, 0.9],
              borderWidth: 2,
            },
            { type: "text", x: 41, y: 560, size: 12, text: "crossing" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        first: "rectangle border",
        second: "crossing",
        x: 41,
        y: 502,
      },
    ]);
  });

  it("warns when text crosses the edge of a borderless filled rectangle", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "rectangle",
              x: 40,
              y: 500,
              width: 200,
              height: 100,
              colorRgb: [0.9, 0.9, 0.9],
            },
            { type: "text", x: 30, y: 560, size: 12, text: "crossing" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      { page: 1, first: "rectangle", second: "crossing", x: 40, y: 500 },
    ]);
  });

  it("does not warn when text sits on a filled rectangle without a border", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "rectangle",
              x: 40,
              y: 500,
              width: 200,
              height: 100,
              colorRgb: [0.9, 0.9, 0.9],
            },
            { type: "text", x: 60, y: 540, text: "panel text" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([]);
  });

  it("does not warn when text sits on a full-page background", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "rectangle",
              x: 0,
              y: 0,
              width: 595.28,
              height: 841.89,
              colorRgb: [0.05, 0.05, 0.1],
            },
            { type: "text", x: 58, y: 700, size: 20, text: "Title" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([]);
  });

  it("warns when a code panel covers text above its lines", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            { type: "text", x: 58, y: 610, size: 9.8, text: "cover" },
            {
              type: "code",
              x: 65,
              y: 600,
              maxWidth: 465,
              size: 7.2,
              lineHeight: 9.4,
              backgroundPadding: 7,
              text: "const a = 1;",
            },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      { page: 1, first: "cover", second: "code block", x: 65, y: 610 },
    ]);
  });

  it("reports a code panel that extends past the page edge", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "code",
              x: 65,
              y: 2,
              maxWidth: 465,
              size: 7.2,
              lineHeight: 9.4,
              backgroundPadding: 7,
              text: "const a = 1;",
            },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        kind: "out-of-bounds",
        first: "code block",
        second: "",
        x: 65,
        y: expect.closeTo(-6.8, 5),
        message: "Code block extends past the bottom page edge.",
      },
    ]);
  });

  it("reports an image that extends past the page edge", async () => {
    const result = await createPdf({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "image",
              x: -10,
              y: 600,
              width: 50,
              height: 50,
              imageBase64: PNG_BASE64,
              imageType: "png",
            },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        kind: "out-of-bounds",
        first: "image",
        second: "",
        x: -10,
        y: 600,
        message: "Image extends past the left page edge.",
      },
    ]);
  });
});

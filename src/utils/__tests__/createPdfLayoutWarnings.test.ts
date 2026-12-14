import { describe, expect, it } from "vitest";

import { PNG_BYTES } from "~~/test/test-utils/media";
import { createPdf } from "../pdfManipulation";

const PNG_BASE64 = PNG_BYTES.toString("base64");

describe("createPdf layout warnings for images and rectangle borders", () => {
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
            { type: "text", x: 30, y: 560, size: 12, text: "crossing" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        first: "rectangle border",
        second: "crossing",
        x: 40,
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
            { type: "text", x: 30, y: 560, size: 12, text: "crossing" },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([
      {
        page: 1,
        first: "rectangle border",
        second: "crossing",
        x: 40,
        y: 502,
      },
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

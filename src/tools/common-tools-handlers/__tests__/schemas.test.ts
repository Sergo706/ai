import { describe, expect, it } from "vitest";
import { z } from "zod";
import { pdfCreatorParams } from "~/tools/common-tools-handlers/schemas";

describe("pdfCreatorParams", () => {
  it("accepts a table item with columns and rows", () => {
    const parsed = pdfCreatorParams.safeParse({
      filename: "table.pdf",
      pages: [
        {
          action: "add",
          items: [
            {
              type: "table",
              x: 48,
              y: 700,
              columns: [{ width: 100 }, { width: 200, align: "right" }],
              rows: [
                ["A", "B"],
                ["C", "D"],
              ],
              headerRow: true,
            },
          ],
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects a table with an empty columns array", () => {
    const parsed = pdfCreatorParams.safeParse({
      pages: [
        {
          action: "add",
          items: [
            {
              type: "table",
              x: 48,
              y: 700,
              columns: [],
              rows: [["A"]],
            },
          ],
        },
      ],
    });

    expect(parsed.success).toBe(false);
  });

  it("exposes the table fields in the generated JSON schema", () => {
    const schema = z.toJSONSchema(pdfCreatorParams, {
      io: "input",
    }) as unknown as {
      properties: {
        pages: {
          items: {
            properties: {
              items: {
                items: {
                  properties: Record<
                    string,
                    { description?: string; enum?: string[] }
                  >;
                };
              };
            };
          };
        };
      };
    };

    const item =
      schema.properties.pages.items.properties.items.items.properties;

    expect(item.type.enum).toContain("table");
    expect(item.type.enum).toContain("code");
    expect(item.columns.description).toMatch(/table columns/i);
    expect(item.rows.description).toMatch(/table rows/i);
    expect(item.columnGap.description).toMatch(/gap between table columns/i);
    expect(item.rowGap.description).toMatch(/gap between table rows/i);
    expect(item.size.description).toMatch(/9 for tables/i);
    expect(item.size.description).toMatch(/9 for code/i);
    expect(item.maxWidth.description).toMatch(/lineHeight/i);
    expect(item.maxWidth.description).toMatch(/required for code/i);
    expect(item.backgroundColorRgb.description).toMatch(
      /background fill for a code block/i,
    );
    expect(item.backgroundPadding.description).toMatch(
      /padding in points between code text/i,
    );
    expect(item.segments.description).toMatch(
      /styled tokens for a code block/i,
    );
    expect(item.link.description).toMatch(/makes this item clickable/i);
  });

  it("lets the model control code pagination", () => {
    const schema = z.toJSONSchema(pdfCreatorParams, {
      io: "input",
    }) as unknown as {
      properties: {
        paginateCode: {
          type?: string;
          default?: unknown;
          description?: string;
        };
      };
    };

    expect(schema.properties.paginateCode).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(schema.properties.paginateCode.description).toMatch(
      /continues on new pages instead of being clipped/i,
    );

    expect(
      pdfCreatorParams.parse({ filename: "a.pdf", pages: [] }).paginateCode,
    ).toBe(true);
    expect(
      pdfCreatorParams.parse({
        filename: "a.pdf",
        pages: [],
        paginateCode: false,
      }).paginateCode,
    ).toBe(false);
  });

  it("accepts a code item with an auto-sized background", () => {
    const parsed = pdfCreatorParams.parse({
      filename: "code.pdf",
      pages: [
        {
          action: "add",
          items: [
            {
              type: "code",
              x: 48,
              y: 700,
              maxWidth: 400,
              text: "const answer = 42;",
              backgroundColorRgb: [0.1, 0.12, 0.16],
              backgroundPadding: 10,
              link: "https://example.com/block",
              segments: [
                { text: "const ", colorRgb: [0.5, 0.5, 0.5] },
                {
                  text: "answer",
                  colorRgb: [0.2, 0.8, 1],
                  bold: true,
                  link: "https://example.com/answer",
                },
              ],
            },
          ],
        },
      ],
    });

    const item = parsed.pages[0].items[0];
    expect(item.type).toBe("code");
    expect(item.maxWidth).toBe(400);
    expect(item.backgroundColorRgb).toEqual([0.1, 0.12, 0.16]);
    expect(item.backgroundPadding).toBe(10);
    expect(item.link).toBe("https://example.com/block");
    expect(item.segments?.[0]).toMatchObject({
      text: "const ",
      colorRgb: [0.5, 0.5, 0.5],
    });
    expect(item.segments?.[1]).toMatchObject({
      text: "answer",
      colorRgb: [0.2, 0.8, 1],
      bold: true,
      link: "https://example.com/answer",
    });
    expect(item.font).toBeUndefined();
  });

  it("rejects a link without an absolute http(s) or mailto scheme", () => {
    const parsed = pdfCreatorParams.safeParse({
      filename: "bad-link.pdf",
      pages: [
        {
          action: "add",
          items: [
            {
              type: "text",
              x: 10,
              y: 10,
              text: "x",
              link: "www.example.com",
            },
          ],
        },
      ],
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toBe(
        "Use an absolute http(s) or mailto URL.",
      );
    }
  });

  it("accepts mailto links", () => {
    const parsed = pdfCreatorParams.safeParse({
      filename: "mail.pdf",
      pages: [
        {
          action: "add",
          items: [
            {
              type: "text",
              x: 10,
              y: 10,
              text: "Mail us",
              link: "mailto:hello@example.com",
            },
          ],
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("leaves size unset so text and tables can default separately", () => {
    const parsed = pdfCreatorParams.parse({
      filename: "defaults.pdf",
      pages: [
        {
          action: "add",
          items: [
            { type: "text", x: 10, y: 20, text: "text" },
            {
              type: "table",
              x: 10,
              y: 40,
              columns: [{ width: 30 }],
              rows: [["cell"]],
            },
          ],
        },
      ],
    });

    expect(parsed.pages[0].items[0].size).toBeUndefined();
    expect(parsed.pages[0].items[1].size).toBeUndefined();
  });
});

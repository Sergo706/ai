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
    expect(item.columns.description).toMatch(/table columns/i);
    expect(item.rows.description).toMatch(/table rows/i);
    expect(item.columnGap.description).toMatch(/gap between table columns/i);
    expect(item.rowGap.description).toMatch(/gap between table rows/i);
    expect(item.size.description).toMatch(/9 for tables/i);
    expect(item.maxWidth.description).toMatch(/lineHeight/i);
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

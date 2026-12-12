import z from "zod";

const colorSchema = z
  .tuple([
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
  ])
  .describe("RGB color as three numbers from 0 to 1: [red, green, blue].");

const pdfItemSchema = z.object({
  type: z
    .enum(["text", "image", "rectangle", "svgPath", "table"])
    .describe(
      "Drawing operation to place on the page. Use 'table' for rows of aligned, automatically wrapped cells.",
    ),
  x: z
    .number()
    .describe("Horizontal offset in points from the LEFT page edge."),
  y: z
    .number()
    .describe(
      "Vertical offset in points from the BOTTOM page edge (PDF coordinates). " +
        "For a top-down layout use y = pageHeight - topOffset. " +
        "For rectangles and images, y is the bottom edge and height extends upward. " +
        "For tables, y is the baseline of the first row and rows flow downward.",
    ),
  text: z
    .string()
    .optional()
    .describe("Text to draw. Required when type is 'text'."),
  size: z
    .number()
    .optional()
    .describe("Font size in points. Defaults to 12 for text and 9 for tables."),
  maxWidth: z
    .number()
    .positive()
    .optional()
    .describe(
      "Maximum line width in points for text. The text is wrapped with the embedded font metrics; each wrapped line is drawn `lineHeight` points below the previous one (default 1.2 x size). Ignored for other item types. Leave vertical space for any extra lines.",
    ),
  lineHeight: z
    .number()
    .positive()
    .optional()
    .describe(
      "Baseline distance in points between wrapped lines of text or table cells (default 1.2 x size).",
    ),
  font: z
    .enum([
      "DejaVu",
      "DejaVuBold",
      "Helvetica",
      "HelveticaBold",
      "TimesRoman",
      "TimesRomanBold",
      "Courier",
      "CourierBold",
    ])
    .default("DejaVu")
    .describe(
      "Font family. DejaVu and DejaVuBold cover non-Latin glyphs; the standard PDF fonts do not (default DejaVu).",
    ),
  imageBase64: z
    .string()
    .optional()
    .describe("Base64-encoded image bytes. Required when type is 'image'."),
  imageType: z
    .enum(["png", "jpg"])
    .optional()
    .describe("Image encoding; must match the bytes in imageBase64."),
  width: z
    .number()
    .optional()
    .describe(
      "Width in points for images and rectangles; ignored for text and svgPath.",
    ),
  height: z
    .number()
    .optional()
    .describe(
      "Height in points for images and rectangles; ignored for text and svgPath.",
    ),
  path: z
    .string()
    .optional()
    .describe(
      "SVG path data (the 'd' attribute). Required when type is 'svgPath'.",
    ),
  scale: z
    .number()
    .optional()
    .describe("Scale factor applied to the SVG path (default 1)."),
  colorRgb: colorSchema.optional(),
  borderColorRgb: colorSchema.optional(),
  borderWidth: z
    .number()
    .optional()
    .describe("Border width in points for rectangles."),
  columns: z
    .array(
      z.object({
        width: z.number().positive().describe("Column width in points."),
        align: z
          .enum(["left", "center", "right"])
          .optional()
          .describe("Horizontal alignment of cell text (default 'left')."),
      }),
    )
    .min(1)
    .optional()
    .describe("Table columns. Required when type is 'table'."),
  rows: z
    .array(z.array(z.string()))
    .min(1)
    .optional()
    .describe(
      "Table rows; each row is an array of cell strings. Missing cells are blank. Required when type is 'table'.",
    ),
  columnGap: z
    .number()
    .min(0)
    .optional()
    .describe("Horizontal gap between table columns in points (default 0)."),
  rowGap: z
    .number()
    .min(0)
    .optional()
    .describe("Vertical gap between table rows in points (default 4)."),
  headerRow: z
    .boolean()
    .optional()
    .describe(
      "Draw the first table row in the bold counterpart of the selected font (default false). Every supported family has a bold face.",
    ),
});

const pageSchema = z.object({
  action: z
    .enum(["add", "modify"])
    .default("add")
    .describe("Add a new page or modify an existing one (default 'add')."),
  pageIndex: z
    .number()
    .optional()
    .describe(
      "Zero-based page index to modify. Required when action is 'modify'; ignored for 'add'.",
    ),
  dimensions: z
    .tuple([z.number(), z.number()])
    .optional()
    .describe(
      "Page size in points as [width, height]. Defaults to A4 [595.28, 841.89]; used only by 'add'.",
    ),
  items: z
    .array(pdfItemSchema)
    .default([])
    .describe("Drawing operations applied in array order."),
});

/** Arguments accepted by the `pdf_creator` tool. */
export const pdfCreatorParams = z.object({
  filename: z
    .string()
    .describe("The name of the file to save, e.g., 'report.pdf'"),
  basePdfBase64: z
    .string()
    .optional()
    .describe(
      "Base64 encoded existing PDF to modify. Leave empty to create a new PDF.",
    ),
  pages: z.array(pageSchema).describe("Pages to add or modify in the PDF"),
  metadata: z
    .object({
      title: z.string().optional().describe("Document title."),
      author: z.string().optional().describe("Author name."),
      subject: z.string().optional().describe("Subject or short description."),
      creator: z
        .string()
        .optional()
        .describe("Application that created the document."),
      keywords: z
        .array(z.string())
        .optional()
        .describe("Search keywords embedded in the PDF."),
    })
    .optional()
    .describe("Document metadata written into the PDF."),
});

/** Arguments accepted by the `currencies_convertor` tool. */
export const currencyParams = z.object({
  amount: z
    .number()
    .positive()
    .describe("Amount to convert; must be greater than zero."),
  from: z
    .string()
    .length(3)
    .toUpperCase()
    .describe("Three-letter ISO currency code to convert from, e.g. USD."),
  to: z
    .string()
    .length(3)
    .toUpperCase()
    .describe("Three-letter ISO currency code to convert to, e.g. EUR."),
});

/**
 * One document read.
 *
 * Chunk indexes are inclusive and both-or-neither: sending only `chunkStart`
 * would request an unbounded tail. The 10-chunk span is enforced by the handler
 * so the error can name the limit.
 */
export const documentParams = z.object({
  documentId: z.number().int().positive().describe("The document to read."),
  chunkStart: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "First chunk index (inclusive). Omit to get the whole document instead.",
    ),
  chunkEnd: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Last chunk index (inclusive). Required when chunkStart is set; at most 10 chunks per read.",
    ),
});

export const listDocumentsParams = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of documents to return (1–100, default 20)."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based offset for pagination (default 0)."),
});

const styleSchema = z.object({
  font: z
    .object({
      bold: z.boolean().optional().describe("Render the text bold."),
      size: z.number().optional().describe("Font size in points."),
      color: z
        .object({
          argb: z.string().describe("ARGB hex color, e.g. 'FFFFFFFF'."),
        })
        .optional()
        .describe("Font color."),
    })
    .optional()
    .describe("Font styling for the affected cells."),
  fill: z
    .object({
      type: z
        .literal("pattern")
        .optional()
        .describe("Fill type; only 'pattern' is supported."),
      pattern: z
        .literal("solid")
        .optional()
        .describe("Pattern style; only 'solid' is supported."),
      fgColor: z
        .object({
          argb: z.string().describe("ARGB hex color, e.g. 'FF4F81BD'."),
        })
        .optional()
        .describe("Fill color."),
    })
    .optional()
    .describe("Cell background fill (XLSX only)."),
  alignment: z
    .object({
      vertical: z
        .enum(["top", "middle", "bottom"])
        .optional()
        .describe("Vertical alignment."),
      horizontal: z
        .enum(["left", "center", "right"])
        .optional()
        .describe("Horizontal alignment."),
    })
    .optional()
    .describe("Cell text alignment (XLSX only)."),
});

/** Arguments accepted by the `create_styled_spreadsheet` tool. */
export const spreadsheetCreatorParams = z.object({
  data: z
    .array(z.record(z.string(), z.unknown()))
    .describe(
      "Array of JSON objects representing the rows of the spreadsheet.",
    ),
  options: z
    .object({
      filename: z
        .string()
        .optional()
        .describe(
          "The name of the file to save, e.g., 'report.xlsx' or 'data.csv'",
        ),
      sheetName: z
        .string()
        .optional()
        .describe("Name of the worksheet (default: 'Sheet1')"),
      format: z
        .enum(["xlsx", "csv"])
        .optional()
        .describe("Output format (default: 'xlsx')"),
      defaultColumnWidth: z
        .number()
        .positive()
        .optional()
        .describe("Default width for columns (default: 25)"),
      columns: z
        .array(
          z.object({
            header: z
              .string()
              .optional()
              .describe("Header text; defaults to the key uppercased."),
            key: z
              .string()
              .optional()
              .describe("Property name to read from each data row."),
            width: z
              .number()
              .positive()
              .optional()
              .describe(
                "Column width in Excel character units (default: defaultColumnWidth).",
              ),
          }),
        )
        .optional()
        .describe(
          "Explicit column definitions. If omitted, columns are auto-generated from the first data row.",
        ),
      headerStyle: styleSchema
        .optional()
        .describe("Styling for the header row (XLSX only)."),
      dataStyle: styleSchema
        .optional()
        .describe("Styling for the data rows (XLSX only)."),
    })
    .optional()
    .describe("Configuration options for the spreadsheet."),
});

import z from "zod";

const colorSchema = z
  .tuple([
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
  ])
  .describe("RGB color as three numbers from 0 to 1: [red, green, blue].");

const linkSchema = z
  .string()
  .regex(/^(https?:\/\/|mailto:)/i, "Use an absolute http(s) or mailto URL.")
  .describe(
    "Absolute URL (http, https or mailto) that makes the item clickable.",
  );

const codePaginationSchema = z
  .boolean()
  .default(true)
  .describe(
    "When true (default), a code block that is taller than the space left on its page continues on new pages instead of being clipped at the bottom page edge. Continuation keeps the same width, background, colors, styled segments and links. Set false to keep the whole code block on its original page. Continuation adds pages to the document, so manual page numbers and tables of contents must account for the shift.",
  );

const pdfItemSchema = z.object({
  type: z
    .enum(["text", "image", "rectangle", "svgPath", "table", "code"])
    .describe(
      "Drawing operation to place on the page. Use 'table' for rows of aligned, automatically wrapped cells. Use 'code' for code blocks; it measures the wrapped lines and draws a background that always contains them.",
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
        "For text and code, y is the baseline of the first line. " +
        "For tables, y is the baseline of the first row and rows flow downward.",
    ),
  text: z
    .string()
    .optional()
    .describe(
      "Text to draw. Required when type is 'text' or 'code', unless a code item supplies segments.",
    ),
  segments: z
    .array(
      z.object({
        text: z.string().describe("Token text. Newlines are allowed."),
        colorRgb: colorSchema
          .optional()
          .describe(
            "Text colour for this segment; falls back to the item's colorRgb.",
          ),
        bold: z
          .boolean()
          .optional()
          .describe(
            "Draw this segment with the bold counterpart of the code font (default false).",
          ),
        link: linkSchema
          .optional()
          .describe(
            "Absolute URL that makes this segment clickable. One annotation is added per visual piece.",
          ),
      }),
    )
    .min(1)
    .optional()
    .describe(
      "Styled tokens for a code block. When supplied, these replace text. The renderer lays them out, wraps them, and sizes the background from the resulting lines, so individual tokens can have their own colors and bold weight without manual x/y calculations.",
    ),
  size: z
    .number()
    .optional()
    .describe(
      "Font size in points. Defaults to 12 for text, 9 for tables, and 9 for code.",
    ),
  maxWidth: z
    .number()
    .positive()
    .optional()
    .describe(
      "Maximum line width in points for text and code. The text is wrapped with the embedded font metrics; each wrapped line is drawn `lineHeight` points below the previous one (default 1.2 x size for text, 1.35 x size for code). Required for code, because the background size is computed from the wrapped lines. Leave vertical space for any extra lines.",
    ),
  lineHeight: z
    .number()
    .positive()
    .optional()
    .describe(
      "Baseline distance in points between wrapped lines of text, table cells, or code (defaults to 1.2 x size for text and tables, 1.35 x size for code).",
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
    .optional()
    .describe(
      "Font family. Text and tables default to DejaVu; code defaults to Courier. DejaVu and DejaVuBold cover non-Latin glyphs; the standard PDF fonts do not.",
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
      "Width in points for images and rectangles; ignored for text, code and svgPath.",
    ),
  height: z
    .number()
    .optional()
    .describe(
      "Height in points for images and rectangles; ignored for text, code and svgPath.",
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
  backgroundColorRgb: colorSchema
    .optional()
    .describe(
      "Background fill for a code block. Defaults to a dark slate. The block is drawn from the wrapped code lines and backgroundPadding, so every line stays inside it.",
    ),
  backgroundPadding: z
    .number()
    .min(0)
    .optional()
    .describe(
      "Padding in points between code text and its background (default 8).",
    ),
  link: linkSchema
    .optional()
    .describe(
      "Absolute URL (http, https or mailto) that makes this item clickable. Text gets one annotation per wrapped line; images, rectangles and code blocks get one covering their bounds. For code segments, set link on the segment instead.",
    ),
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
      "Zero-based page index to modify. Counts existing pages plus pages added earlier in this call; automatic code continuation pages are not addressable. Required when action is 'modify'; ignored for 'add'.",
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
  paginateCode: codePaginationSchema,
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

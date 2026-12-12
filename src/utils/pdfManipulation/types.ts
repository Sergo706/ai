/** Fonts accepted by text and table items. */
export type PdfFontName =
  | "Helvetica"
  | "HelveticaBold"
  | "TimesRoman"
  | "TimesRomanBold"
  | "Courier"
  | "CourierBold"
  | "DejaVu"
  | "DejaVuBold";

/** The slice of `pdf-lib`'s `PDFFont` that text wrapping needs. */
export interface TextMeasurer {
  widthOfTextAtSize(text: string, size: number): number;
}

/** One column in a `type: "table"` item. */
export interface PdfTableColumn {
  /** Column width in points. */
  width: number;
  /**
   * Horizontal alignment of cell text inside the column.
   *
   * @default "left"
   */
  align?: "left" | "center" | "right";
}

/** One overlap between two measured text boxes. */
export interface PdfLayoutWarning {
  /** 1-based page number. */
  page: number;
  /** Text of the first item. */
  first: string;
  /** Text of the second item. */
  second: string;
  /** Left edge of the overlapping region, in points. */
  x: number;
  /** Baseline of the overlapping line, in points. */
  y: number;
}

/** Result returned by {@link createPdf}. */
export interface CreatePdfResult {
  buffer: Buffer;
  filename?: string;
  mimeType: string;
  base64Data: string;
  /** Measured text-box overlaps found before the document was saved. */
  warnings: PdfLayoutWarning[];
}

/** Arguments for {@link readPdf}. */
export interface ReadPdfParams {
  /** The PDF bytes. */
  fileBuffer: Buffer;
  /**
   * Pages to read from the first one on.
   *
   * @default 0 - every page
   */
  maxPages?: number;
  /**
   * Prepend a metadata block (title, author, page count).
   *
   * @default true
   */
  includeMetadata?: boolean;
}

/** Arguments for {@link createPdf}. */
export interface CreateOrModifyPdfParams {
  /**
   * Filename to report back with the buffer.
   *
   * Omitted from the result when not given.
   */
  filename?: string;
  /** Base64 PDF to modify; a new document is created when omitted. */
  basePdfBase64?: string;
  /** Document metadata, applied to the document. */
  metadata?: {
    title?: string;
    author?: string;
    subject?: string;
    creator?: string;
    keywords?: string[];
  };

  /** Pages to add or modify, applied in order. */
  pages: {
    /**
     * Add a new page, or draw onto an existing one.
     *
     * `modify` requires `pageIndex`.
     */
    action: "add" | "modify";
    /** 0-based page to modify. Required when `action` is `"modify"`. */
    pageIndex?: number;
    /**
     * Page size in points for `add`.
     *
     * @default [595.28, 841.89] - A4
     */
    dimensions?: [number, number];
    /** What to draw on the page, in order. */
    items: {
      /** Which of the drawing modes to use. */
      type: "text" | "image" | "rectangle" | "svgPath" | "table";
      /** Left position in points. */
      x: number;
      /**
       * Bottom position in points, PDF-style: measured from the page edge.
       *
       * For tables, this is the baseline of the first row; rows flow downward.
       */
      y: number;
      /** Text for `type: "text"`. */
      text?: string;
      /**
       * Font size in points for `type: "text"` and `type: "table"`.
       *
       * @default 12 for text, 9 for tables
       */
      size?: number;
      /**
       * Maximum line width in points for `type: "text"`.
       *
       * The text is wrapped with the embedded font metrics. Wrapped lines are
       * drawn below the first, `lineHeight` points apart.
       */
      maxWidth?: number;
      /**
       * Baseline distance in points between wrapped lines.
       *
       * @default 1.2 × `size`
       */
      lineHeight?: number;
      /**
       * Font for `type: "text"` and `type: "table"`. The `DejaVu` faces cover
       * non-Latin scripts.
       *
       * @default "DejaVu"
       */
      font?: PdfFontName;
      /** Base64 image bytes for `type: "image"`. */
      imageBase64?: string;
      /** Image encoding; must match the bytes. */
      imageType?: "png" | "jpg";
      /** Width in points for images and rectangles. */
      width?: number;
      /** Height in points for images and rectangles. */
      height?: number;
      /** SVG path data for `type: "svgPath"`. */
      path?: string;
      /** Scale factor for `type: "svgPath"`. */
      scale?: number;
      /** Fill colour as `[r, g, b]` in 0-1; black when omitted. */
      colorRgb?: [number, number, number];
      /** Border colour as `[r, g, b]` in 0-1. */
      borderColorRgb?: [number, number, number];
      /** Border width in points. */
      borderWidth?: number;
      /** Columns for `type: "table"`. At least one is required. */
      columns?: PdfTableColumn[];
      /** Rows for `type: "table"`; each row is an array of cell strings. */
      rows?: string[][];
      /**
       * Horizontal gap between table columns in points.
       *
       * @default 0
       */
      columnGap?: number;
      /**
       * Vertical gap between table rows in points.
       *
       * @default 4
       */
      rowGap?: number;
      /**
       * Draw the first table row in the bold counterpart of `font`.
       *
       * @default false
       */
      headerRow?: boolean;
    }[];
  }[];
}

/** One drawing instruction in a page definition. */
export type PdfPageItem =
  CreateOrModifyPdfParams["pages"][number]["items"][number];

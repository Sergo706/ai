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

/**
 * One styled segment inside a `type: "code"` block.
 *
 */
export interface PdfCodeSegment {
  /** Text for this segment. Newlines are allowed. */
  text: string;
  /** Text colour for this segment; falls back to the item's `colorRgb`. */
  colorRgb?: [number, number, number];
  /**
   * Draw this segment with the bold counterpart of the code font.
   *
   * @default false
   */
  bold?: boolean;
  /**
   * Absolute URL that makes this segment clickable.
   *
   * One link annotation is added for each visual run the segment occupies.
   */
  link?: string;
}

/** One layout problem found before the document was saved. */
export interface PdfLayoutWarning {
  /** 1-based page number. */
  page: number;
  /**
   * What kind of problem was found. Older cached warnings omit this field
   * because they only ever reported overlaps.
   */
  kind?: "overlap" | "out-of-bounds";
  /** Text of the first item, or the first line that fell outside the page. */
  first: string;
  /** Text of the second item; empty for an out-of-bounds warning. */
  second: string;
  /** Left edge of the overlapping region, in points. */
  x: number;
  /** Baseline of the first line, in points. */
  y: number;
  /** Human-readable detail for warnings that need more than the two strings. */
  message?: string;
}

/** Result returned by {@link createPdf}. */
export interface CreatePdfResult {
  buffer: Buffer;
  filename?: string;
  mimeType: string;
  base64Data: string;
  /** Measured layout problems (overlaps and out-of-bounds text). */
  warnings: PdfLayoutWarning[];
  /** Final number of pages in the document, including continuation pages. */
  pageCount: number;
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

  /**
   * Continue `type: "code"` items that overflow their page on new pages.
   *
   */
  paginateCode?:
    | boolean
    | {
        /**
         * Space between the top page edge and a continuation chunk, in points.
         *
         * @default 56
         */
        topMargin?: number;
        /**
         * Space kept free above the bottom page edge, in points.
         *
         * @default 48
         */
        bottomMargin?: number;
      };

  /** Pages to add or modify, applied in order. */
  pages: {
    /**
     * Add a new page, or draw onto an existing one.
     *
     * `modify` requires `pageIndex`.
     */
    action: "add" | "modify";
    /**
     * 0-based page to modify. Required when `action` is `"modify"`.
     *
     * Indices count the pages in the input document plus pages added by earlier
     * `add` instructions in this call. Continuation pages created by
     * `paginateCode` are not addressable.
     */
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
      type: "text" | "image" | "rectangle" | "svgPath" | "table" | "code";
      /** Left position in points. */
      x: number;
      /**
       * Bottom position in points, PDF-style: measured from the page edge.
       *
       * For tables, this is the baseline of the first row; rows flow downward.
       * For code blocks, this is the baseline of the first line; the block grows
       * upward and downward from it.
       */
      y: number;
      /** Text for `type: "text"` and `type: "code"`. */
      text?: string;
      /**
       * Styled segments for `type: "code"`. When supplied, these replace `text`
       * and the renderer lays them out with per-segment colours and bold weights.
       */
      segments?: PdfCodeSegment[];
      /**
       * Font size in points for `type: "text"`, `type: "table"` and
       * `type: "code"`.
       *
       * @default 12 for text, 9 for tables and code
       */
      size?: number;
      /**
       * Maximum line width in points for `type: "text"` and `type: "code"`.
       *
       * The text is wrapped with the embedded font metrics. For code blocks it
       * is required, because the background is sized from the wrapped lines.
       * Wrapped lines are drawn below the first, `lineHeight` points apart.
       */
      maxWidth?: number;
      /**
       * Baseline distance in points between wrapped lines.
       *
       * @default 1.2 × `size`
       */
      lineHeight?: number;
      /**
       * Font for `type: "text"`, `type: "table"` and `type: "code"`. Text and
       * tables default to `DejaVu`; code blocks default to `Courier`.
       * The `DejaVu` faces cover non-Latin scripts.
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
      /**
       * Background fill for `type: "code"` as `[r, g, b]` in 0-1.
       *
       * The background rectangle is measured from the wrapped code lines and
       * the padding, so it always contains every line. Defaults to a dark
       * slate when omitted.
       */
      backgroundColorRgb?: [number, number, number];
      /**
       * Padding between the code text and its background, in points.
       *
       * @default 8
       */
      backgroundPadding?: number;
      /**
       * Absolute URL (http, https or mailto) that makes this item clickable.
       *
       * Text gets one annotation per wrapped line. Images, rectangles and code
       * blocks get one annotation covering their bounds. Tables and SVG paths
       * are not linkable.
       */
      link?: string;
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

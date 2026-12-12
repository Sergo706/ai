import { Readable } from "stream";
import { SpreadsheetOptions } from "./types/SpreadsheetsManipulation";
import { loadPeer } from "./loadPeerDepend";

type Cell = import("exceljs").Cell;
type Worksheet = import("exceljs").Worksheet;
type Style = import("exceljs").Style;
type Workbook = import("exceljs").Workbook;

/**
 * The ambient `exceljs` declarations advertise a named `Workbook` export, but
 * the shipped build is CommonJS and only puts it on `default`. Declaring the
 * real shape keeps the accessor honest about what Node returns.
 */
interface ExceljsPeer {
  default: { Workbook: new () => Workbook };
}

let exceljsModule: ExceljsPeer | undefined;

async function loadExceljs(): Promise<ExceljsPeer> {
  exceljsModule ??= await loadPeer<ExceljsPeer>(
    "exceljs",
    "the spreadsheet tools",
  );
  return exceljsModule;
}

function cellToText(cell: Cell): string {
  const value = cell.value;

  if (value instanceof Date) return value.toISOString();

  const text = cell.text.trim();
  if (text) return text;

  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function toTableCell(value: string): string {
  return value.replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|");
}

function worksheetToMarkdown(worksheet: Worksheet): string {
  const rows: string[][] = [];

  worksheet.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell) => {
      cells.push(toTableCell(cellToText(cell)));
    });
    if (cells.length > 0) rows.push(cells);
  });

  if (rows.length === 0) return "";

  const [header, ...body] = rows;
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...body.map((cells) => `| ${cells.join(" | ")} |`),
  ];

  return `${lines.join("\n")}\n`;
}

/**
 * Render an XLSX workbook as Markdown tables.
 *
 * Requires the optional `exceljs` peer.
 *
 * @param buffer - The workbook bytes.
 * @returns One Markdown table per non-empty sheet, prefixed with an `##` heading
 * when there is more than one. Empty string when the workbook has no rows.
 */
export async function readXlsxToMarkdown(buffer: Buffer): Promise<string> {
  const { default: exceljs } = await loadExceljs();
  const workbook: Workbook = new exceljs.Workbook();
  await workbook.xlsx.load(
    buffer as unknown as Parameters<typeof workbook.xlsx.load>[0],
  );

  const sheets = workbook.worksheets
    .map((worksheet: Worksheet) => ({
      name: worksheet.name,
      markdown: worksheetToMarkdown(worksheet),
    }))
    .filter((sheet: { markdown: string }) => sheet.markdown.length > 0);

  if (sheets.length === 0) return "";
  if (sheets.length === 1) return sheets[0].markdown;

  return sheets
    .map(
      (sheet: { name: string; markdown: string }) =>
        `## ${sheet.name}\n\n${sheet.markdown}`,
    )
    .join("\n");
}

/**
 * Render a CSV file as a Markdown table.
 *
 * Requires the optional `exceljs` peer.
 *
 * @param buffer - The CSV bytes.
 * @returns The first sheet as a Markdown table with the first row as header.
 */
export async function readCsvToMarkdown(buffer: Buffer): Promise<string> {
  const { default: exceljs } = await loadExceljs();
  const workbook: Workbook = new exceljs.Workbook();

  const stream = Readable.from(buffer);
  await workbook.csv.read(stream);

  const worksheet: Worksheet = workbook.worksheets[0];
  return worksheetToMarkdown(worksheet);
}

/**
 * Build a styled spreadsheet from an array of records.
 *
 * Requires the optional `exceljs` peer. Columns default to the keys of the first
 * row, and the header row uses a bold blue default unless overridden.
 *
 * @param data - Rows to write; each object becomes a row.
 * @param options - Sheet name, format, columns, and styling.
 * @returns The file as a `buffer` (plus `base64Data`, `mimeType`, `format`)
 * with the `filename` you passed in.
 * @example
 * ```ts
 * const { buffer, mimeType } = await generateStyledSpreadsheet(rows, {
 *   filename: "report.xlsx",
 * });
 * ```
 */
export async function generateStyledSpreadsheet<
  T extends Record<string, unknown>,
>(
  data: T[],
  options: SpreadsheetOptions = {},
): Promise<{
  buffer: Buffer;
  format: "xlsx" | "csv";
  jsonData: T[];
  filename?: string;
  mimeType: string;
  base64Data: string;
}> {
  const {
    sheetName = "Sheet1",
    defaultColumnWidth = 25,
    headerStyle,
    dataStyle,
  } = options;

  const { default: exceljs } = await loadExceljs();
  const workbook: Workbook = new exceljs.Workbook();
  const worksheet: Worksheet = workbook.addWorksheet(sheetName);

  // Report tables routinely exceed one portrait page, which spills trailing
  // columns onto a second printed page. Scale to a single landscape page
  // instead; rows may still paginate as needed.
  worksheet.pageSetup = {
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
  };

  const columnDefinitions =
    options.columns && options.columns.length > 0
      ? options.columns.map((column) => ({
          ...column,
          header: column.header ?? column.key?.toUpperCase(),
          width: column.width ?? defaultColumnWidth,
        }))
      : data.length > 0
        ? Object.keys(data[0]).map((key) => ({
            header: key.toUpperCase(),
            key: key,
            width: defaultColumnWidth,
          }))
        : undefined;

  if (columnDefinitions) worksheet.columns = columnDefinitions;
  if (data.length > 0) worksheet.addRows(data);

  if (columnDefinitions) {
    const headerRow = worksheet.getRow(1);
    headerRow.font = headerStyle?.font ?? {
      bold: true,
      color: { argb: "FFFFFFFF" },
      size: 12,
    };
    headerRow.fill = headerStyle?.fill ?? {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF4F81BD" },
    };

    headerRow.alignment = headerStyle?.alignment ?? {
      vertical: "middle",
      horizontal: "center",
    };
    if (headerStyle?.border) headerRow.border = headerStyle.border;
  }

  if (data.length > 0) {
    const defaultBorder: Partial<Style>["border"] = {
      top: { style: "thin" },
      left: { style: "thin" },
      bottom: { style: "thin" },
      right: { style: "thin" },
    };

    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1) return;

      row.eachCell((cell) => {
        cell.border = dataStyle?.border ?? defaultBorder;
        if (dataStyle?.font) cell.font = dataStyle.font;
        if (dataStyle?.fill) cell.fill = dataStyle.fill;
        if (dataStyle?.alignment) cell.alignment = dataStyle.alignment;
      });
    });
  }

  const format = options.format ?? "xlsx";
  const buffer =
    format === "csv"
      ? ((await workbook.csv.writeBuffer()) as unknown as Buffer)
      : ((await workbook.xlsx.writeBuffer()) as unknown as Buffer);

  const mimeType =
    format === "csv"
      ? "text/csv"
      : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  return {
    buffer,
    format,
    jsonData: data,
    filename: options.filename,
    mimeType,
    base64Data: buffer.toString("base64"),
  };
}

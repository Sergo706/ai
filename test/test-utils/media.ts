import { Buffer } from "node:buffer";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { ToolMediaImage } from "~/chat/media/types";
import type { ImageDetail, ToolImagePart } from "~/types/MessageContent";

export const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

export const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");

export const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from("WEBPVP8 "),
  Buffer.alloc(8),
]);

export const WAV_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVE"),
  Buffer.from("fmt "),
  Buffer.from([0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00]),
  Buffer.from([0x80, 0x3e, 0x00, 0x00, 0x00, 0x7d, 0x00, 0x00]),
  Buffer.from([0x02, 0x00, 0x10, 0x00]),
  Buffer.from("data"),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);

export const MP4_HEADER_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00,
  0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

export type FileData = Buffer | Uint8Array | string;

function toBlobPart(data: Buffer | Uint8Array): Uint8Array<ArrayBuffer> {
  if (data.buffer instanceof ArrayBuffer) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

export function makeFile(name: string, type: string, data: FileData): File {
  const part = typeof data === "string" ? data : toBlobPart(data);
  return new File([part], name, { type });
}

export function toDataUri(mimeType: string, data: Uint8Array): string {
  return `data:${mimeType};base64,${Buffer.from(data).toString("base64")}`;
}

export function makeImagePart(
  data: Uint8Array = PNG_BYTES,
  options: { mimeType?: string; detail?: ImageDetail } = {},
): ToolImagePart {
  return {
    type: "image_url",
    image_url: {
      url: toDataUri(options.mimeType ?? "image/png", data),
      detail: options.detail ?? "auto",
    },
  };
}

export function makeToolMediaImage(
  toolName: string,
  toolCallId: string,
  part: ToolImagePart = makeImagePart(),
): ToolMediaImage {
  return { toolName, toolCallId, part };
}

export async function makePdf(pages: readonly string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  for (const text of pages) {
    const page = doc.addPage([300, 200]);
    page.drawText(text, { x: 20, y: 160, size: 14, font });
  }

  return Buffer.from(await doc.save());
}

export async function makeXlsx(
  rows: readonly (readonly (string | number)[])[],
): Promise<Buffer> {
  const exceljs = (await import("exceljs")).default as {
    Workbook: new () => import("exceljs").Workbook;
  };
  const workbook = new exceljs.Workbook();
  const sheet = workbook.addWorksheet("Sheet1");

  for (const row of rows) sheet.addRow([...row]);

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

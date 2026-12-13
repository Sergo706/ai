/* eslint-disable @typescript-eslint/prefer-for-of */
import { Buffer, File } from "node:buffer";
import { TextDecoder } from "node:util";

export type BinaryInput = File | Uint8Array | Buffer;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
async function toBuffer(data: BinaryInput): Promise<Buffer> {
  if (data instanceof File) {
    return Buffer.from(await data.arrayBuffer());
  }
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function isLikelyUtf8Text(buf: Buffer): boolean {
  let sample = buf.subarray(0, Math.min(buf.length, 8192));

  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i];
    if (byte === 0x00 || byte < 0x09 || (byte > 0x0d && byte < 0x20)) {
      return false;
    }
  }

  let end = sample.length;
  while (end > 0 && (sample[end - 1] & 0xc0) === 0x80) {
    end--;
  }

  if (end > 0 && sample[end - 1] >= 0xc0) {
    const lead = sample[end - 1];
    const expectedLen =
      (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (sample.length - (end - 1) < expectedLen) {
      sample = sample.subarray(0, end - 1);
    }
  }

  try {
    utf8Decoder.decode(sample);
    return true;
  } catch {
    return false;
  }
}

export async function isSupportedDocOrText(
  input: BinaryInput,
): Promise<boolean> {
  const buf = await toBuffer(input);
  if (buf.byteLength === 0) return false;

  // PDF
  const pdfHead = buf.subarray(0, Math.min(buf.length, 1024));
  if (pdfHead.includes("%PDF-")) {
    return true;
  }

  // XLSX
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  ) {
    return buf.includes("xl/workbook.xml") || buf.includes("xl/");
  }

  //  CSV & any text/* (txt, md, csv, json, xml, html, tsv, code, etc.)
  if (
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) ||
      (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return true;
  }

  return isLikelyUtf8Text(buf);
}

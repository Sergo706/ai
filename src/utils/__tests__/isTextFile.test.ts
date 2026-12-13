import { Buffer, File } from "node:buffer";
import { describe, expect, it } from "vitest";

import { isSupportedDocOrText } from "../isTextFile";

function utf8(value: string): Buffer {
  return Buffer.from(value, "utf8");
}

describe("isSupportedDocOrText", () => {
  it("returns false for empty input", async () => {
    expect(await isSupportedDocOrText(Buffer.alloc(0))).toBe(false);
    expect(await isSupportedDocOrText(new File([], "empty.txt"))).toBe(false);
  });

  it("accepts a PDF header at the start", async () => {
    expect(await isSupportedDocOrText(utf8("%PDF-1.7\nbody"))).toBe(true);
  });

  it("accepts a PDF header inside the first 1024 bytes", async () => {
    const bytes = Buffer.concat([Buffer.alloc(100), utf8("%PDF-1.4")]);
    expect(await isSupportedDocOrText(bytes)).toBe(true);
  });

  it("ignores a PDF header beyond the first 1024 bytes", async () => {
    const bytes = Buffer.alloc(1100);
    bytes.write("%PDF-1.7", 1024, "ascii");

    expect(await isSupportedDocOrText(bytes)).toBe(false);
  });

  it("accepts an XLSX container", async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      utf8("xl/workbook.xml"),
    ]);

    expect(await isSupportedDocOrText(bytes)).toBe(true);
  });

  it("rejects a ZIP that is not an XLSX workbook", async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from([0x00, 0x01, 0x02, 0x03]),
    ]);

    expect(await isSupportedDocOrText(bytes)).toBe(false);
  });

  it("accepts UTF-16 with a little-endian BOM", async () => {
    const bytes = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("hello", "utf16le"),
    ]);

    expect(await isSupportedDocOrText(bytes)).toBe(true);
  });

  it("accepts UTF-16 with a big-endian BOM", async () => {
    const bytes = Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]);

    expect(await isSupportedDocOrText(bytes)).toBe(true);
  });

  it("accepts UTF-8 text", async () => {
    expect(await isSupportedDocOrText(utf8("plain text body"))).toBe(true);
  });

  it("accepts multibyte UTF-8", async () => {
    expect(await isSupportedDocOrText(utf8("héllo — 世界"))).toBe(true);
  });

  it("rejects a NUL byte", async () => {
    expect(await isSupportedDocOrText(Buffer.from("a\u0000b"))).toBe(false);
  });

  it("rejects a disallowed control byte", async () => {
    expect(await isSupportedDocOrText(Buffer.from("a\u0001b"))).toBe(false);
  });

  it("rejects invalid UTF-8", async () => {
    expect(await isSupportedDocOrText(Buffer.from([0xc3, 0x28]))).toBe(false);
  });

  it("accepts a File whose bytes are text", async () => {
    expect(await isSupportedDocOrText(new File(["hello"], "a.txt"))).toBe(true);
  });

  it("checks only the viewed bytes of a Uint8Array", async () => {
    const backing = Buffer.concat([Buffer.from([0x00, 0x01]), utf8("hello")]);
    const view = backing.subarray(2);

    expect(await isSupportedDocOrText(view)).toBe(true);
  });

  it("checks only the first 8192 bytes", async () => {
    const beforeSample = Buffer.alloc(8192, 0x61);
    beforeSample[8191] = 0x00;
    expect(await isSupportedDocOrText(beforeSample)).toBe(false);

    const afterSample = Buffer.alloc(8193, 0x61);
    afterSample[8192] = 0x00;
    expect(await isSupportedDocOrText(afterSample)).toBe(true);
  });

  it("trims an incomplete multibyte sequence at the sample edge", async () => {
    const bytes = Buffer.alloc(8192, 0x61);
    bytes[8191] = 0xe2;

    expect(await isSupportedDocOrText(bytes)).toBe(true);
  });
});

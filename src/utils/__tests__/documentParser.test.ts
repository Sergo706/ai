import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import { parseDocuments } from "../documentParser";
import { makeFile, makePdf, makeXlsx } from "~~/test/test-utils/media";

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("parseDocuments", () => {
  it("returns an empty list when no files are given", async () => {
    expect(await parseDocuments(undefined)).toEqual([]);
    expect(await parseDocuments([])).toEqual([]);
  });

  it("reads a text file verbatim", async () => {
    const file = makeFile("notes.txt", "text/plain", "hello world");

    expect(await parseDocuments([file])).toEqual([
      { fileName: "notes.txt", fileType: "text/plain", content: "hello world" },
    ]);
  });

  it("reads a markdown file verbatim", async () => {
    const body = "# Title\n\nbody";
    const file = makeFile("notes.md", "text/markdown", body);

    expect(await parseDocuments([file])).toEqual([
      { fileName: "notes.md", fileType: "text/markdown", content: body },
    ]);
  });

  it("keeps multiple files in input order", async () => {
    const first = makeFile("a.txt", "text/plain", "alpha");
    const second = makeFile("b.txt", "text/plain", "beta");

    expect(await parseDocuments([first, second])).toEqual([
      { fileName: "a.txt", fileType: "text/plain", content: "alpha" },
      { fileName: "b.txt", fileType: "text/plain", content: "beta" },
    ]);
  });

  it("renders CSV as a Markdown table", async () => {
    const file = makeFile("a.csv", "text/csv", "name,age\nalice,30\n");

    const [parsed] = await parseDocuments([file]);

    expect(parsed).toEqual({
      fileName: "a.csv",
      fileType: "text/csv",
      content: "| name | age |\n| --- | --- |\n| alice | 30 |\n",
    });
  });

  it("renders an XLSX workbook as a Markdown table", async () => {
    const bytes = await makeXlsx([
      ["name", "age"],
      ["alice", 30],
    ]);
    const file = makeFile("a.xlsx", XLSX_MIME, bytes);

    const [parsed] = await parseDocuments([file]);

    expect(parsed).toEqual({
      fileName: "a.xlsx",
      fileType: XLSX_MIME,
      content: "| name | age |\n| --- | --- |\n| alice | 30 |\n",
    });
  });

  it("extracts a PDF with its metadata block", async () => {
    const bytes = await makePdf(["Page one body", "Page two body"]);
    const file = makeFile("a.pdf", "application/pdf", bytes);

    const [parsed] = await parseDocuments([file]);

    expect(parsed.fileName).toBe("a.pdf");
    expect(parsed.fileType).toBe("application/pdf");
    expect(parsed.content.startsWith("## PDF Metadata\n")).toBe(true);
    expect(parsed.content).toContain("- Total Pages: 2");
    expect(parsed.content).toContain("--- Page 1 ---");
    expect(parsed.content).toContain("Page one body");
    expect(parsed.content).toContain("Page two body");
  });

  it("caps the pages read from a PDF", async () => {
    const bytes = await makePdf(["Page one", "Page two", "Page three"]);
    const file = makeFile("a.pdf", "application/pdf", bytes);

    const [parsed] = await parseDocuments([file], { maxPdfPages: 2 });

    expect(parsed.content).toContain("Page one");
    expect(parsed.content).toContain("Page two");
    expect(parsed.content).not.toContain("Page three");
    expect(parsed.content).toContain("- Total Pages: 3");
  });

  it("accepts a custom mime type and reads it as text", async () => {
    const file = makeFile("data.bin", "application/octet-stream", "raw text");

    const [parsed] = await parseDocuments([file], {
      mimeTypes: ["application/octet-stream"],
    });

    expect(parsed).toEqual({
      fileName: "data.bin",
      fileType: "application/octet-stream",
      content: "raw text",
    });
  });

  it("rejects more files than the default cap", async () => {
    const files = ["a", "b", "c", "d"].map((name) =>
      makeFile(`${name}.txt`, "text/plain", name),
    );

    await expect(parseDocuments(files)).rejects.toThrow(
      "At most 3 files can be attached",
    );
  });

  it("honours a custom file cap", async () => {
    const files = ["a", "b"].map((name) =>
      makeFile(`${name}.txt`, "text/plain", name),
    );

    await expect(parseDocuments(files, { maxFiles: 1 })).rejects.toThrow(
      "At most 1 files can be attached",
    );
  });

  it("rejects a file over the byte cap", async () => {
    const file = makeFile("a.txt", "text/plain", "x".repeat(20));

    await expect(parseDocuments([file], { maxBytes: 10 })).rejects.toThrow(
      '"a.txt" is larger than 10 bytes',
    );
  });

  it("rejects an unsupported mime type", async () => {
    const file = makeFile("a.bin", "application/octet-stream", "binary");

    await expect(parseDocuments([file])).rejects.toThrow(
      '"a.bin" has an unsupported type: application/octet-stream',
    );
  });

  it("propagates a PDF parser failure", async () => {
    const file = makeFile("bad.pdf", "application/pdf", "not a pdf");

    await expect(parseDocuments([file])).rejects.toThrow(/Failed to read PDF/);
  });

  it("keeps the parsed bytes of an empty text file", async () => {
    const file = makeFile("empty.txt", "text/plain", Buffer.alloc(0));

    expect(await parseDocuments([file])).toEqual([
      { fileName: "empty.txt", fileType: "text/plain", content: "" },
    ]);
  });
});

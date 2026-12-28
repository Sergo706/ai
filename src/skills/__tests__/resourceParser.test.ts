import { describe, expect, it } from "vitest";
import {
  buildMinimalPdfBuffer,
  TINY_PNG_BUFFER,
} from "../../../test/test-utils/skillFixtures";
import { isToolMediaOutput } from "../../tools/toolResult";
import { parseSkillResource } from "../resources/parseSkillResource";

describe("parseSkillResource", () => {
  it("wraps string resources in <file> tags and enforces maxBytes", async () => {
    const out = await parseSkillResource("references/notes.md", "Hello world");
    expect(out).toBe('<file name="references/notes.md">\nHello world\n</file>');

    await expect(
      parseSkillResource("references/big.txt", "1234567890", { maxBytes: 5 }),
    ).rejects.toThrow("exceeds maxBytes limit (5)");
  });

  it("parses JSON, CSV, and real PDF document assets via parseFiles()", async () => {
    const jsonOut = await parseSkillResource("assets/schema.json", {
      data: Buffer.from('{"ok":true}', "utf8"),
      name: "assets/schema.json",
      mimeType: "application/json",
    });
    expect(jsonOut).toBe(
      '<file name="assets/schema.json">\n{"ok":true}\n</file>',
    );

    const csvOut = await parseSkillResource("assets/prices.csv", {
      data: Buffer.from("item,price\napple,3\n", "utf8"),
      name: "assets/prices.csv",
      mimeType: "text/csv",
    });
    expect(typeof csvOut).toBe("string");
    expect(csvOut).toContain('<file name="assets/prices.csv">');
    expect(csvOut).toContain("apple");

    const pdfBuf = buildMinimalPdfBuffer("Quarterly Revenue Report");
    const pdfOut = await parseSkillResource("assets/report.pdf", {
      data: pdfBuf,
      name: "assets/report.pdf",
      mimeType: "application/pdf",
    });
    expect(typeof pdfOut).toBe("string");
    expect(pdfOut).toContain('<file name="assets/report.pdf">');
    expect(pdfOut).toContain("Quarterly Revenue Report");
  });

  it("parses real PNG image assets into ToolMediaOutput with a single marker and image_url part", async () => {
    const out = await parseSkillResource(
      "assets/logo.png",
      {
        data: TINY_PNG_BUFFER,
        name: "assets/logo.png",
        mimeType: "image/png",
      },
      { images: { detail: "high" } },
    );

    expect(isToolMediaOutput(out)).toBe(true);
    if (!isToolMediaOutput(out)) return;

    expect(out.content).toBe("");
    expect(out.parts?.length).toBe(2);
    expect(out.parts?.[0]).toStrictEqual({
      type: "text",
      text: `<image name="assets/logo.png" mimeType="image/png" bytes="${String(TINY_PNG_BUFFER.byteLength)}" />`,
    });
    expect(out.parts?.[1]).toMatchObject({
      type: "image_url",
      image_url: {
        detail: "high",
      },
    });
    if (out.parts?.[1]?.type === "image_url") {
      expect(
        out.parts[1].image_url.url.startsWith("data:image/png;base64,"),
      ).toBe(true);
    }
  });

  it("returns a clear fallback note for audio assets when whisper.cpp is not configured", async () => {
    const out = await parseSkillResource("assets/clip.mp3", {
      data: Buffer.from("ID3dummy", "utf8"),
      name: "assets/clip.mp3",
      mimeType: "audio/mpeg",
    });
    expect(out).toBe(
      '[Audio resource "assets/clip.mp3" could not be transcribed because whisper.cpp is not configured.]',
    );

    const mp4Out = await parseSkillResource("assets/clip.mp4", {
      data: new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      name: "assets/clip.mp4",
      mimeType: "video/mp4",
    });
    expect(mp4Out).toBe(
      '[Audio resource "assets/clip.mp4" could not be transcribed because whisper.cpp is not configured.]',
    );
  });

  it("auto-infers MIME type when omitted on Uint8Array resources", async () => {
    const out = await parseSkillResource("references/plain.txt", {
      data: new Uint8Array(Buffer.from("hello from uint8", "utf8")),
    });
    expect(out).toBe(
      '<file name="references/plain.txt">\nhello from uint8\n</file>',
    );
  });

  it("rejects unsupported binary assets and oversized binary files", async () => {
    const binaryData = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00]);
    await expect(
      parseSkillResource("assets/blob.bin", {
        data: binaryData,
        name: "assets/blob.bin",
        mimeType: "application/octet-stream",
      }),
    ).rejects.toThrow("unsupported type");

    await expect(
      parseSkillResource(
        "assets/big.txt",
        {
          data: Buffer.from("0123456789", "utf8"),
          name: "assets/big.txt",
          mimeType: "text/plain",
        },
        { maxBytes: 4 },
      ),
    ).rejects.toThrow("exceeds maxBytes limit (4)");
  });
});

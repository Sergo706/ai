import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RequestAbortedError } from "~/tools/execution/errors";
import { libLog } from "~~/test/test-utils/logger";
import {
  JPEG_BYTES,
  makeFile,
  makeImagePart,
  makePdf,
  makeXlsx,
  MP4_HEADER_BYTES,
  PNG_BYTES,
  toDataUri,
  WAV_BYTES,
} from "~~/test/test-utils/media";
import {
  clearFfmpegConfig,
  clearWhisperConfig,
  describeIfWhisper,
  installFfmpegConfig,
  installWhisperConfig,
  itIfMp4,
  itIfWhisper,
  makeSpeechMp4,
  makeSpeechWav,
  readFfmpegConfig,
  readWhisperConfig,
  restoreFfmpegConfig,
  restoreWhisperConfig,
} from "~~/test/test-utils/whisper";
import { resolveToolMedia } from "../toolMedia";
import { toolResult } from "../toolResult";

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const meta = { toolName: "inspect", toolCallId: "call-1" };

describe("resolveToolMedia — pass-through and pre-parsed parts", () => {
  it.each(["plain", { a: 1 }, null, undefined, 0])(
    "passes non-ToolMediaOutput value %j through with no parts",
    async (value) => {
      const resolved = await resolveToolMedia(value, meta, {
        images: { enabled: true },
        documents: { enabled: true },
        audio: { enabled: true },
      });

      expect(resolved).toStrictEqual({ rawContent: value, parts: [] });
    },
  );

  it("keeps pre-parsed text parts and drops pre-parsed image_url parts when images are disabled", async () => {
    const raw = toolResult("done", {
      parts: [
        { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
        makeImagePart(PNG_BYTES, { detail: "low" }),
        { type: "text", text: '<file name="a.txt">\nhi\n</file>' },
      ],
    });

    const resolved = await resolveToolMedia(raw, meta, undefined);

    expect(resolved).toStrictEqual({
      rawContent: "done",
      parts: [
        { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
        { type: "text", text: '<file name="a.txt">\nhi\n</file>' },
      ],
    });
  });

  it("forwards pre-parsed image_url parts when images.enabled is true and applies detail override or fallback", async () => {
    const pngPart = makeImagePart(PNG_BYTES, { detail: "low" });
    const raw = toolResult("snap", {
      parts: [
        { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
        pngPart,
      ],
    });

    const preserved = await resolveToolMedia(raw, meta, {
      images: { enabled: true },
    });
    expect(preserved.parts[1]).toStrictEqual({
      type: "image_url",
      image_url: { url: pngPart.image_url.url, detail: "low" },
    });

    const overridden = await resolveToolMedia(raw, meta, {
      images: { enabled: true, detail: "high" },
    });
    expect(overridden.parts[1]).toStrictEqual({
      type: "image_url",
      image_url: { url: pngPart.image_url.url, detail: "high" },
    });
  });
});

describe("resolveToolMedia — raw files parsing", () => {
  it("parses raw image files into a marker text part followed by an image_url part", async () => {
    const raw = toolResult("screenshot ready", {
      files: [{ type: "image", source: PNG_BYTES }],
    });

    const resolved = await resolveToolMedia(raw, meta, {
      images: { enabled: true, detail: "low" },
    });

    expect(resolved).toStrictEqual({
      rawContent: "screenshot ready",
      parts: [
        { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
        {
          type: "image_url",
          image_url: {
            url: toDataUri("image/png", PNG_BYTES),
            detail: "low",
          },
        },
      ],
    });
  });

  it("parses raw PDF, CSV, XLSX, and plain-text documents when documents.enabled is true", async () => {
    const pdf = await makePdf(["First page text", "Second page text"]);
    const xlsx = await makeXlsx([
      ["k", "v"],
      ["a", 1],
    ]);

    const raw = toolResult("parsed", {
      files: [
        {
          type: "document",
          source: {
            data: pdf,
            name: "report.pdf",
            mimeType: "application/pdf",
          },
        },
        {
          type: "document",
          source: makeFile("rows.csv", "text/csv", "h1,h2\nx,y\n"),
        },
        {
          type: "document",
          source: { data: xlsx, name: "sheet.xlsx", mimeType: XLSX_MIME },
        },
      ],
    });

    const resolved = await resolveToolMedia(raw, meta, {
      documents: { enabled: true, maxPdfPages: 1 },
    });

    expect(resolved.rawContent).toBe("parsed");
    expect(resolved.parts).toHaveLength(3);
    const pdfPart = resolved.parts[0];
    expect(pdfPart.type).toBe("text");
    if (pdfPart.type === "text") {
      expect(pdfPart.text).toContain('<file name="report.pdf">');
      expect(pdfPart.text).toContain("First page text");
      expect(pdfPart.text).not.toContain("Second page text");
    }
    expect(resolved.parts[1]).toStrictEqual({
      type: "text",
      text: '<file name="rows.csv">\n| h1 | h2 |\n| --- | --- |\n| x | y |\n\n</file>',
    });
    expect(resolved.parts[2]).toStrictEqual({
      type: "text",
      text: '<file name="sheet.xlsx">\n| k | v |\n| --- | --- |\n| a | 1 |\n\n</file>',
    });
  });

  it("emits an explicit omission note listing every disabled attachment kind", async () => {
    const raw = toolResult("raw", {
      files: [
        { type: "image", source: PNG_BYTES },
        { type: "image", source: JPEG_BYTES },
        {
          type: "document",
          source: makeFile("a.txt", "text/plain", "hello"),
        },
        {
          type: "audio",
          source: makeFile("clip.wav", "audio/wav", WAV_BYTES),
        },
      ],
    });

    const resolved = await resolveToolMedia(raw, meta, undefined);

    expect(resolved).toStrictEqual({
      rawContent: "raw",
      parts: [
        {
          type: "text",
          text: "[Tool attachments omitted because model.tools.media is not enabled for them: 2 image(s), 1 document(s), 1 audio file(s)]",
        },
      ],
    });
  });

  it("parses enabled file kinds while omitting disabled kinds in the same call", async () => {
    const raw = toolResult("mixed", {
      files: [
        {
          type: "document",
          source: makeFile("note.txt", "text/plain", "body"),
        },
        { type: "image", source: PNG_BYTES },
      ],
    });

    const resolved = await resolveToolMedia(raw, meta, {
      documents: { enabled: true },
      images: { enabled: false },
    });

    expect(resolved).toStrictEqual({
      rawContent: "mixed",
      parts: [
        { type: "text", text: '<file name="note.txt">\nbody\n</file>' },
        {
          type: "text",
          text: "[Tool attachments omitted because model.tools.media is not enabled for them: 1 image(s)]",
        },
      ],
    });
  });

  it("inherits shared maxBytes unless the branch overrides it, and warns instead of throwing on parse failure", async () => {
    const raw = toolResult("too-big", {
      files: [{ type: "image", source: PNG_BYTES }],
    });

    // Shared maxBytes = 10 rejects the 70-byte PNG.
    const rejected = await resolveToolMedia(raw, meta, {
      maxBytes: 10,
      images: { enabled: true },
    });
    expect(rejected).toStrictEqual({ rawContent: "too-big", parts: [] });
    expect(libLog.warn).toHaveBeenCalledWith(
      { tool: "inspect", err: expect.any(Error) as Error },
      "[tools] Failed to parse binary files returned by tool",
    );

    // Branch maxBytes overrides shared maxBytes and succeeds.
    const accepted = await resolveToolMedia(raw, meta, {
      maxBytes: 10,
      images: { enabled: true, maxBytes: 1_000 },
    });
    expect(accepted.parts).toHaveLength(2);
    expect(accepted.parts[1]?.type).toBe("image_url");
  });

  it("respects branch allowedMimes and fetchRemoteUrls: false", async () => {
    const rejected = await resolveToolMedia(
      toolResult("gif-only", {
        files: [{ type: "image", source: PNG_BYTES }],
      }),
      meta,
      { images: { enabled: true, allowedMimes: ["image/gif"] } },
    );
    expect(rejected.parts).toEqual([]);
    expect(libLog.warn).toHaveBeenCalledWith(
      { tool: "inspect", err: expect.any(Error) as Error },
      "[tools] Failed to parse binary files returned by tool",
    );

    const remote = await resolveToolMedia(
      toolResult("remote", {
        files: [{ type: "image", source: "https://example.com/frame.png" }],
      }),
      meta,
      { images: { enabled: true, fetchRemoteUrls: false, detail: "low" } },
    );
    expect(remote).toStrictEqual({
      rawContent: "remote",
      parts: [
        {
          type: "text",
          text: '<image mimeType="application/octet-stream" bytes="0" />',
        },
        {
          type: "image_url",
          image_url: { url: "https://example.com/frame.png", detail: "low" },
        },
      ],
    });
  });

  it("rethrows RequestAbortedError when the AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const raw = toolResult("aborted", {
      files: [{ type: "image", source: PNG_BYTES }],
    });

    await expect(
      resolveToolMedia(
        raw,
        meta,
        { images: { enabled: true } },
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("skips audio files cleanly without throwing when whisper is not configured", async () => {
    const state = readWhisperConfig();
    clearWhisperConfig();
    try {
      const resolved = await resolveToolMedia(
        toolResult("audio-tool", {
          files: [
            {
              type: "audio",
              source: makeFile("call.wav", "audio/wav", WAV_BYTES),
            },
          ],
        }),
        meta,
        { audio: { enabled: true } },
      );

      expect(resolved).toStrictEqual({ rawContent: "audio-tool", parts: [] });
      expect(libLog.warn).toHaveBeenCalledWith(
        { audio: 1 },
        "whisper.cpp is not configured; skipping audio attachments",
      );
    } finally {
      restoreWhisperConfig(state);
    }
  });
  it("skips MP4 binary files cleanly with a warning when ffmpegBin is not configured", async () => {
    const whisperState = readWhisperConfig();
    const ffmpegState = readFfmpegConfig();
    installWhisperConfig();
    clearFfmpegConfig();
    try {
      const resolved = await resolveToolMedia(
        toolResult("clip-ready", {
          files: [{ type: "audio", source: MP4_HEADER_BYTES }],
        }),
        meta,
        { audio: { enabled: true } },
      );

      expect(resolved).toStrictEqual({ rawContent: "clip-ready", parts: [] });
      expect(libLog.warn).toHaveBeenCalledWith(
        { filename: "audio_0" },
        "ffmpeg is not configured; skipping MP4/M4A file",
      );
    } finally {
      restoreFfmpegConfig(ffmpegState);
      restoreWhisperConfig(whisperState);
    }
  });
});

describeIfWhisper("resolveToolMedia — audio transcription", () => {
  let speech: Buffer;
  let original = readWhisperConfig();
  let originalFfmpeg = readFfmpegConfig();

  beforeAll(async () => {
    original = readWhisperConfig();
    originalFfmpeg = readFfmpegConfig();
    installWhisperConfig();
    installFfmpegConfig();
    speech = await makeSpeechWav("the quick brown fox jumps over the lazy dog");
  });

  afterAll(() => {
    restoreFfmpegConfig(originalFfmpeg);
    restoreWhisperConfig(original);
  });

  itIfWhisper(
    "transcribes a raw audio file into a video_transcript part",
    async () => {
      const resolved = await resolveToolMedia(
        toolResult("recorded", {
          files: [
            {
              type: "audio",
              source: makeFile("voice.wav", "audio/wav", speech),
            },
          ],
        }),
        meta,
        { audio: { enabled: true } },
      );

      expect(resolved.rawContent).toBe("recorded");
      expect(resolved.parts).toHaveLength(1);
      const part = resolved.parts[0];
      expect(part.type).toBe("text");
      if (part.type === "text") {
        expect(
          part.text.startsWith('<video_transcript name="voice.wav">\n'),
        ).toBe(true);
        expect(part.text.toLowerCase()).toContain("quick brown fox");
        expect(part.text.endsWith("\n</video_transcript>")).toBe(true);
      }
    },
  );

  itIfMp4(
    "transcribes a raw MP4 binary buffer returned by a custom tool into a video_transcript part",
    async () => {
      const speechMp4 = await makeSpeechMp4(
        "the quick brown fox jumps over the lazy dog",
      );
      const resolved = await resolveToolMedia(
        toolResult("clip-ready", {
          files: [{ type: "audio", source: speechMp4 }],
        }),
        meta,
        { audio: { enabled: true } },
      );

      expect(resolved.rawContent).toBe("clip-ready");
      expect(resolved.parts).toHaveLength(1);
      const part = resolved.parts[0];
      expect(part.type).toBe("text");
      if (part.type === "text") {
        expect(
          part.text.startsWith('<video_transcript name="audio_0">\n'),
        ).toBe(true);
        expect(part.text.toLowerCase()).toContain("quick brown fox");
        expect(part.text.endsWith("\n</video_transcript>")).toBe(true);
      }
    },
  );
});

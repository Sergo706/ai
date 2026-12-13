import { Buffer } from "node:buffer";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { libLog } from "~~/test/test-utils/logger";
import {
  clearWhisperConfig,
  describeIfWhisper,
  installWhisperConfig,
  itIfWhisper,
  makeSpeechWav,
  readWhisperConfig,
  restoreWhisperConfig,
} from "~~/test/test-utils/whisper";
import {
  GIF_BYTES,
  makeFile,
  makePdf,
  PNG_BYTES,
} from "~~/test/test-utils/media";
import { parseFiles, type FileInput } from "../attachments";
import { RequestAbortedError } from "../../tools/execution/errors";

vi.setConfig({ testTimeout: 90_000 });

const originalWhisperConfig = readWhisperConfig();

beforeAll(() => {
  installWhisperConfig();
});

afterAll(() => {
  restoreWhisperConfig(originalWhisperConfig);
});

function documentInput(
  name: string,
  type: string,
  body: string | Uint8Array,
): FileInput {
  return {
    type: "document",
    source:
      typeof body === "string"
        ? makeFile(name, type, body)
        : { data: body, name, mimeType: type },
  };
}

describe("parseFiles", () => {
  it("returns no parts for an empty batch", async () => {
    await expect(parseFiles([])).resolves.toEqual([]);
  });

  it("wraps a text document in a file tag", async () => {
    const parts = await parseFiles([
      {
        type: "document",
        source: makeFile("notes.txt", "text/plain", "hello world"),
      },
    ]);

    expect(parts).toEqual([
      { type: "text", text: '<file name="notes.txt">\nhello world\n</file>' },
    ]);
  });

  it("accepts raw document bytes with a name and MIME type", async () => {
    const parts = await parseFiles([
      documentInput("rows.csv", "text/csv", "name,age\nalice,30\n"),
    ]);

    expect(parts).toEqual([
      {
        type: "text",
        text: '<file name="rows.csv">\n| name | age |\n| --- | --- |\n| alice | 30 |\n\n</file>',
      },
    ]);
  });

  it("extracts a PDF through the parser", async () => {
    const pdf = await makePdf(["Page one body", "Page two body"]);
    const parts = await parseFiles([
      { type: "document", source: makeFile("a.pdf", "application/pdf", pdf) },
    ]);

    expect(parts).toHaveLength(1);

    const [part] = parts;

    expect(part.type).toBe("text");
    if (part.type !== "text") throw new Error("expected a text part");

    expect(part.text.startsWith('<file name="a.pdf">\n## PDF Metadata\n')).toBe(
      true,
    );
    expect(part.text).toContain("- Total Pages: 2");
    expect(part.text).toContain("Page one body");
    expect(part.text).toContain("Page two body");
    expect(part.text.endsWith("\n</file>")).toBe(true);
  });

  it("escapes a document name inside the file tag", async () => {
    const parts = await parseFiles([
      {
        type: "document",
        source: makeFile('a&b".txt', "text/plain", "body"),
      },
    ]);

    expect(parts).toEqual([
      {
        type: "text",
        text: '<file name="a&amp;b&quot;.txt">\nbody\n</file>',
      },
    ]);
  });

  it("forwards document limits", async () => {
    const files: FileInput[] = ["a", "b"].map((name) =>
      documentInput(`${name}.txt`, "text/plain", name),
    );

    await expect(
      parseFiles(files, { documents: { maxFiles: 1 } }),
    ).rejects.toThrow("At most 1 files can be attached");
  });

  it("maps an image to an OpenAI image part with the requested detail", async () => {
    const parts = await parseFiles(
      [
        {
          type: "image",
          source: makeFile("pixel.png", "image/png", PNG_BYTES),
        },
      ],
      { imageDetail: "high" },
    );

    expect(parts).toEqual([
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
          detail: "high",
        },
      },
    ]);
  });

  it("defaults image detail to auto", async () => {
    const parts = await parseFiles([{ type: "image", source: PNG_BYTES }]);

    expect(parts).toEqual([
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
          detail: "auto",
        },
      },
    ]);
  });

  it("forwards image options", async () => {
    const parts = await parseFiles(
      [{ type: "image", source: "https://example.com/photo.png" }],
      { images: { fetchRemoteUrls: false } },
    );

    expect(parts).toEqual([
      {
        type: "image_url",
        image_url: {
          url: "https://example.com/photo.png",
          detail: "auto",
        },
      },
    ]);
  });

  it("forwards audio fetch options", async () => {
    await expect(
      parseFiles([{ type: "audio", source: "https://example.com/call.wav" }], {
        audio: { fetchRemoteUrls: false },
      }),
    ).rejects.toThrow(
      "Failed to parse 1 file(s): call.wav: Remote audio fetching is disabled",
    );
  });

  it("aggregates image errors into one thrown message", async () => {
    await expect(
      parseFiles([
        { type: "image", source: Buffer.from("not an image") },
        { type: "image", source: "" },
      ]),
    ).rejects.toThrow(
      "Failed to parse 2 file(s): image_0: Unrecognized or non-image binary format; image_1: Empty image string",
    );

    expect(libLog.error).toHaveBeenCalledTimes(1);
    expect(libLog.error.mock.calls[0]?.[1]).toBe(
      "Failed to parse attached files",
    );
  });

  it("groups documents before images", async () => {
    const parts = await parseFiles([
      { type: "image", source: PNG_BYTES },
      documentInput("a.txt", "text/plain", "alpha"),
      { type: "image", source: makeFile("b.gif", "image/gif", GIF_BYTES) },
      documentInput("b.txt", "text/plain", "beta"),
    ]);

    expect(parts.map((part) => part.type)).toEqual([
      "text",
      "text",
      "image_url",
      "image_url",
    ]);
    expect(parts[0]).toEqual({
      type: "text",
      text: '<file name="a.txt">\nalpha\n</file>',
    });
    expect(parts[1]).toEqual({
      type: "text",
      text: '<file name="b.txt">\nbeta\n</file>',
    });
    expect(parts[2]).toMatchObject({
      type: "image_url",
      image_url: {
        url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
      },
    });
    expect(parts[3]).toMatchObject({
      type: "image_url",
      image_url: {
        url: `data:image/gif;base64,${GIF_BYTES.toString("base64")}`,
      },
    });
  });

  it("skips audio with a warning when whisper is not configured", async () => {
    const state = readWhisperConfig();

    try {
      clearWhisperConfig();

      const parts = await parseFiles([
        {
          type: "audio",
          source: makeFile("call.wav", "audio/wav", Buffer.alloc(0)),
        },
        {
          type: "document",
          source: makeFile("notes.txt", "text/plain", "hello"),
        },
      ]);

      expect(parts).toEqual([
        { type: "text", text: '<file name="notes.txt">\nhello\n</file>' },
      ]);
      expect(libLog.warn).toHaveBeenCalledWith(
        { audio: 1 },
        "whisper.cpp is not configured; skipping audio attachments",
      );
      expect(libLog.error).not.toHaveBeenCalled();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("returns no parts for an audio-only batch when whisper is not configured", async () => {
    const state = readWhisperConfig();

    try {
      clearWhisperConfig();

      await expect(
        parseFiles([
          {
            type: "audio",
            source: makeFile("call.wav", "audio/wav", Buffer.alloc(0)),
          },
        ]),
      ).resolves.toEqual([]);
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("rejects a pre-aborted signal before parsing", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      parseFiles(
        [{ type: "document", source: makeFile("a.txt", "text/plain", "a") }],
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);

    expect(libLog.debug).not.toHaveBeenCalled();
    expect(libLog.error).not.toHaveBeenCalled();
  });

  it("aborts between parser phases", async () => {
    const controller = new AbortController();
    const pending = parseFiles(
      [{ type: "document", source: makeFile("a.txt", "text/plain", "a") }],
      { signal: controller.signal },
    );

    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
    expect(libLog.error).not.toHaveBeenCalled();
  });

  it("logs the batch counts and the parsed part count", async () => {
    const parts = await parseFiles([
      documentInput("a.txt", "text/plain", "alpha"),
      { type: "image", source: PNG_BYTES },
    ]);

    expect(parts).toHaveLength(2);
    expect(libLog.debug).toHaveBeenCalledWith(
      { documents: 1, images: 1, audio: 0 },
      "Parsing attached files",
    );
    expect(libLog.debug).toHaveBeenCalledWith(
      { parts: 2 },
      "Parsed attached files",
    );
  });
});

describeIfWhisper("parseFiles audio", () => {
  let speech: Buffer;

  beforeAll(async () => {
    speech = await makeSpeechWav("the quick brown fox jumps over the lazy dog");
  });

  itIfWhisper("groups documents, images and audio in that order", async () => {
    const name = 'call & "notes".wav';
    const parts = await parseFiles([
      { type: "audio", source: makeFile(name, "audio/wav", speech) },
      { type: "image", source: PNG_BYTES },
      documentInput("notes.txt", "text/plain", "hello"),
    ]);

    expect(parts.map((part) => part.type)).toEqual([
      "text",
      "image_url",
      "text",
    ]);
    expect(parts[0]).toEqual({
      type: "text",
      text: '<file name="notes.txt">\nhello\n</file>',
    });
    expect(parts[1]).toMatchObject({
      type: "image_url",
      image_url: {
        url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
      },
    });

    const transcript = parts[2];

    expect(transcript.type).toBe("text");
    if (transcript.type !== "text") throw new Error("expected a text part");

    expect(
      transcript.text.startsWith(
        '<video_transcript name="call &amp; &quot;notes&quot;.wav">\n',
      ),
    ).toBe(true);
    expect(transcript.text.toLowerCase()).toContain("quick brown fox");
    expect(transcript.text.endsWith("\n</video_transcript>")).toBe(true);
  });

  itIfWhisper(
    "cleans up transcribed files when another audio file fails",
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "parse-files-audio-"));

      try {
        await expect(
          parseFiles(
            [
              {
                type: "audio",
                source: makeFile("good.wav", "audio/wav", speech),
              },
              { type: "audio", source: Buffer.alloc(0) },
            ],
            { audio: { tempDir } },
          ),
        ).rejects.toThrow(
          "Failed to parse 1 file(s): audio_1: Empty audio buffer",
        );

        expect(await readdir(tempDir)).toEqual([]);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );
});

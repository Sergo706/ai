import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Kysely } from "kysely";

import { aiClients, getDb, getStorage } from "~/config/config.js";
import { fromJson } from "~/db/utils.js";
import type { Database } from "~/db/schema.js";
import type { ParsedFilePart } from "~/types/MessageContent.js";
import { clearRuns } from "~/runs/runRegistry.js";
import { clearConfiguredCache, truncateAll } from "~~/test/test-utils/services";
import {
  delta,
  embeddingFake,
  installEmbeddingFake,
  installStreamFake,
  streamFake,
  type StreamFake,
} from "~~/test/test-utils/streamLlm";
import {
  makeFile,
  makePdf,
  PNG_BYTES,
  WAV_BYTES,
} from "~~/test/test-utils/media";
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
import { buildAgent } from "../agent.js";

const DIMENSIONS = 8;
const originalWhisperConfig = readWhisperConfig();

let db: Kysely<Database>;

function baseConfig() {
  return {
    model: { model: "test-model", temperature: 0.5, maxTokens: 512 },
    systemInstructions: "You are a test agent.",
    conversation: { persist: true },
  };
}

function useStream(fake: StreamFake): void {
  installStreamFake(aiClients(), fake);
}

function userContent(fake: StreamFake): unknown {
  const body = fake.calls[0] as
    { messages: { role: string; content: unknown }[] } | undefined;
  const user = body?.messages.find((message) => message.role === "user");
  if (!user) throw new Error("The captured call has no user message");
  return user.content;
}

async function storedMessages() {
  const rows = await db
    .selectFrom("messages")
    .select(["role", "content", "parts"])
    .orderBy("id", "asc")
    .execute();

  return rows.map((row) => ({
    role: row.role,
    content: row.content,
    parts: fromJson<ParsedFilePart[]>(row.parts),
  }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  clearRuns();
  db = getDb();
  await truncateAll(db, "sqlite");
  clearConfiguredCache(getStorage());
  installEmbeddingFake(aiClients("embedding"), embeddingFake(DIMENSIONS));
});

afterEach(() => {
  clearRuns();
});

describe("buildAgent — universal attachments", () => {
  it("stores a document part and keeps the prompt raw", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await agent.complete({
      message: "summarize",
      userId: "u-doc",
      files: [makeFile("notes.txt", "text/plain", "hello")],
    });

    const expected =
      '<file name="notes.txt">\nhello\n</file>\n\n[USER MESSAGE]\nsummarize';

    expect(userContent(fake)).toBe(expected);
    expect(await storedMessages()).toEqual([
      {
        role: "user",
        content: "summarize",
        parts: [
          { type: "text", text: '<file name="notes.txt">\nhello\n</file>' },
        ],
      },
      { role: "assistant", content: "ok", parts: null },
    ]);

    await agent.close();
  });

  it("normalizes a plain image File into an image_url part", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: {
        imageDetail: "auto",
        images: { enabled: true, imageDetail: "low" },
      },
    });

    await agent.complete({
      message: "what is this?",
      userId: "u-img",
      files: [makeFile("pixel.png", "image/png", PNG_BYTES)],
    });

    expect(userContent(fake)).toEqual([
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
          detail: "low",
        },
      },
      { type: "text", text: "[USER MESSAGE]\nwhat is this?" },
    ]);
    expect(await storedMessages()).toEqual([
      {
        role: "user",
        content: "what is this?",
        parts: [
          {
            type: "image_url",
            image_url: {
              url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
              detail: "low",
            },
          },
        ],
      },
      { role: "assistant", content: "ok", parts: null },
    ]);

    await agent.close();
  });

  it("replays stored image parts on a later turn", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    const first = await agent.complete({
      message: "what is this?",
      userId: "u-img-history",
      files: [makeFile("pixel.png", "image/png", PNG_BYTES)],
    });

    await agent.complete({
      message: "and now?",
      userId: "u-img-history",
      conversationId: first.conversationId,
    });

    const body = fake.calls.at(-1) as {
      messages: { role: string; content: unknown }[];
    };
    const messages = body.messages.filter((message) => message.role === "user");

    expect(messages[0]?.content).toEqual([
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
          detail: "auto",
        },
      },
      { type: "text", text: "[USER MESSAGE]\nwhat is this?" },
    ]);
    expect(messages[1]?.content).toBe("and now?");

    await agent.close();
  });

  it("skips images when the image attachment kind is disabled", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { images: { enabled: false } },
    });

    await agent.complete({
      message: "what is this?",
      userId: "u-img-off",
      files: [makeFile("pixel.png", "image/png", PNG_BYTES)],
    });

    expect(userContent(fake)).toBe("what is this?");
    expect(libLog.warn).toHaveBeenCalledWith(
      { type: "image", count: 1 },
      "Attachment type is disabled; skipping",
    );
    expect(await storedMessages()).toEqual([
      { role: "user", content: "what is this?", parts: null },
      { role: "assistant", content: "ok", parts: null },
    ]);

    await agent.close();
  });

  it("skips documents when the document attachment kind is disabled", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { documents: { enabled: false } },
    });

    await agent.complete({
      message: "summarize",
      userId: "u-doc-off",
      files: [makeFile("notes.txt", "text/plain", "hello")],
    });

    expect(userContent(fake)).toBe("summarize");
    expect(libLog.warn).toHaveBeenCalledWith(
      { type: "document", count: 1 },
      "Attachment type is disabled; skipping",
    );

    await agent.close();
  });

  it("skips audio when the audio attachment kind is disabled", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { audio: { enabled: false } },
    });

    await agent.complete({
      message: "listen",
      userId: "u-audio-off",
      files: [
        {
          type: "audio",
          source: makeFile("call.wav", "audio/wav", WAV_BYTES),
        },
      ],
    });

    expect(userContent(fake)).toBe("listen");
    expect(libLog.warn).toHaveBeenCalledWith(
      { type: "audio", count: 1 },
      "Attachment type is disabled; skipping",
    );

    await agent.close();
  });

  it("does not throw when whisper is not configured", async () => {
    const state = readWhisperConfig();
    clearWhisperConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent(baseConfig());

      await agent.complete({
        message: "transcribe",
        userId: "u-audio-missing",
        files: [
          {
            type: "audio",
            source: makeFile("call.wav", "audio/wav", WAV_BYTES),
          },
          {
            type: "document",
            source: makeFile("notes.txt", "text/plain", "hello"),
          },
        ],
      });

      expect(userContent(fake)).toBe(
        '<file name="notes.txt">\nhello\n</file>\n\n[USER MESSAGE]\ntranscribe',
      );
      expect(libLog.warn).toHaveBeenCalledWith(
        { audio: 1 },
        "whisper.cpp is not configured; skipping audio attachments",
      );

      await agent.close();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("enforces the total file cap", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { maxFiles: 1 },
    });

    await expect(
      agent.complete({
        message: "x",
        userId: "u-max-files",
        files: [
          makeFile("a.txt", "text/plain", "a"),
          makeFile("b.txt", "text/plain", "b"),
        ],
      }),
    ).rejects.toThrow("At most 1 files can be attached");

    await agent.close();
  });

  it("forwards maxBytes to the document parser", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { maxBytes: 10 },
    });

    await expect(
      agent.complete({
        message: "x",
        userId: "u-max-bytes",
        files: [makeFile("a.txt", "text/plain", "x".repeat(20))],
      }),
    ).rejects.toThrow('"a.txt" is larger than 10 bytes');

    await agent.close();
  });

  it("forwards maxBytes to the image parser", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { maxBytes: 4 },
    });

    await expect(
      agent.complete({
        message: "x",
        userId: "u-image-max-bytes",
        files: [makeFile("pixel.png", "image/png", PNG_BYTES)],
      }),
    ).rejects.toThrow(
      `Failed to parse 1 file(s): pixel.png: Image exceeds max size of 4 bytes (got ${String(PNG_BYTES.byteLength)} bytes)`,
    );

    await agent.close();
  });

  it("forwards maxBytes to the audio parser", async () => {
    const state = readWhisperConfig();
    installWhisperConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent({
        ...baseConfig(),
        attachments: { maxBytes: 4 },
      });

      await expect(
        agent.complete({
          message: "x",
          userId: "u-audio-max-bytes",
          files: [makeFile("call.wav", "audio/wav", WAV_BYTES)],
        }),
      ).rejects.toThrow(
        `Failed to parse 1 file(s): call.wav: Audio exceeds max size of 4 bytes (got ${String(WAV_BYTES.byteLength)} bytes)`,
      );

      await agent.close();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("enforces a per-parser document cap", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { documents: { enabled: true, maxFiles: 1 } },
    });

    await expect(
      agent.complete({
        message: "x",
        userId: "u-doc-cap",
        files: [
          makeFile("a.txt", "text/plain", "a"),
          makeFile("b.txt", "text/plain", "b"),
        ],
      }),
    ).rejects.toThrow("At most 1 document files can be attached");

    await agent.close();
  });

  it("forwards allowedMimes to the image parser", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: {
        images: { enabled: true, allowedMimes: ["image/jpeg"] },
      },
    });

    await expect(
      agent.complete({
        message: "x",
        userId: "u-image-mimes",
        files: [makeFile("pixel.png", "image/png", PNG_BYTES)],
      }),
    ).rejects.toThrow(
      'Failed to parse 1 file(s): pixel.png: Unsupported image format "image/png" for LLM input (allowed: image/jpeg)',
    );

    await agent.close();
  });

  it("forwards image fetch options", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: {
        images: { enabled: true, fetchRemoteUrls: false },
      },
    });

    await agent.complete({
      message: "see",
      userId: "u-image-fetch",
      files: [{ type: "image", source: "https://example.com/photo.png" }],
    });

    expect(userContent(fake)).toEqual([
      {
        type: "image_url",
        image_url: {
          url: "https://example.com/photo.png",
          detail: "auto",
        },
      },
      { type: "text", text: "[USER MESSAGE]\nsee" },
    ]);

    await agent.close();
  });

  it("forwards audio fetch options", async () => {
    const state = readWhisperConfig();
    installWhisperConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent({
        ...baseConfig(),
        attachments: {
          audio: { enabled: true, fetchRemoteUrls: false },
        },
      });

      await expect(
        agent.complete({
          message: "x",
          userId: "u-audio-fetch",
          files: [{ type: "audio", source: "https://example.com/call.wav" }],
        }),
      ).rejects.toThrow(
        "Failed to parse 1 file(s): call.wav: Remote audio fetching is disabled",
      );

      await agent.close();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("forwards allowedMimes to the audio parser", async () => {
    const state = readWhisperConfig();
    installWhisperConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent({
        ...baseConfig(),
        attachments: {
          audio: { enabled: true, allowedMimes: ["audio/mpeg"] },
        },
      });

      await expect(
        agent.complete({
          message: "x",
          userId: "u-audio-mimes",
          files: [makeFile("call.wav", "audio/wav", WAV_BYTES)],
        }),
      ).rejects.toThrow(
        'Failed to parse 1 file(s): call.wav: Unsupported audio format "audio/wav" (allowed: audio/mpeg)',
      );

      await agent.close();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("forwards maxPdfPages to the document parser", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const pdf = await makePdf(["Page one", "Page two"]);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { documents: { enabled: true, maxPdfPages: 1 } },
    });

    await agent.complete({
      message: "summarize",
      userId: "u-pdf",
      files: [makeFile("a.pdf", "application/pdf", pdf)],
    });

    const content = userContent(fake);

    expect(typeof content).toBe("string");
    expect(content).toContain("Page one");
    expect(content).not.toContain("Page two");

    await agent.close();
  });

  it("forwards custom document MIME types", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: {
        documents: { enabled: true, mimeTypes: ["application/octet-stream"] },
      },
    });

    await agent.complete({
      message: "read",
      userId: "u-mime",
      files: [makeFile("data.bin", "application/octet-stream", "raw text")],
    });

    expect(userContent(fake)).toBe(
      '<file name="data.bin">\nraw text\n</file>\n\n[USER MESSAGE]\nread',
    );

    await agent.close();
  });

  it("forwards global document MIME types", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { mimeTypes: ["application/octet-stream"] },
    });

    await agent.complete({
      message: "read",
      userId: "u-global-mime",
      files: [makeFile("data.bin", "application/octet-stream", "raw text")],
    });

    expect(userContent(fake)).toBe(
      '<file name="data.bin">\nraw text\n</file>\n\n[USER MESSAGE]\nread',
    );

    await agent.close();
  });

  it("bypasses the semantic cache when files are attached", async () => {
    const fake = streamFake([delta("fresh answer", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      semanticCache: { similarity: 0.9, windowHours: 24 },
    });

    const first = await agent.complete({
      message: "What is our refund window?",
      userId: "u-cache-file",
    });

    expect(first.cached).toBe(false);

    const callsAfterFirst = fake.calls.length;
    const second = await agent.complete({
      message: "What is our refund window?",
      userId: "u-cache-file",
      files: [makeFile("policy.txt", "text/plain", "refunds take 30 days")],
    });

    expect(second.cached).toBe(false);
    expect(fake.calls.length).toBeGreaterThan(callsAfterFirst);

    await agent.close();
  });
});

describeIfWhisper("buildAgent — audio attachments", () => {
  let speech: Buffer;

  beforeAll(async () => {
    installWhisperConfig();
    speech = await makeSpeechWav("the quick brown fox jumps over the lazy dog");
  });

  afterAll(() => {
    restoreWhisperConfig(originalWhisperConfig);
  });

  itIfWhisper("inlines and persists a transcript", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await agent.complete({
      message: "summarize",
      userId: "u-audio-ok",
      files: [makeFile("call.wav", "audio/wav", speech)],
    });

    const content = userContent(fake);

    expect(typeof content).toBe("string");
    const text = content as string;

    expect(text.startsWith('<video_transcript name="call.wav">\n')).toBe(true);
    expect(text.toLowerCase()).toContain("quick brown fox");
    expect(
      text.endsWith("\n</video_transcript>\n\n[USER MESSAGE]\nsummarize"),
    ).toBe(true);
    expect(await storedMessages()).toEqual([
      {
        role: "user",
        content: "summarize",
        parts: [
          {
            type: "text",
            text: text.slice(0, -"\n\n[USER MESSAGE]\nsummarize".length),
          },
        ],
      },
      { role: "assistant", content: "ok", parts: null },
    ]);

    await agent.close();
  });
});

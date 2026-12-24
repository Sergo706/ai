import { Buffer } from "node:buffer";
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
import { makeFile, MP4_HEADER_BYTES } from "~~/test/test-utils/media";
import { libLog } from "~~/test/test-utils/logger";
import {
  clearFfmpegConfig,
  clearWhisperConfig,
  describeIfMp4,
  installFfmpegConfig,
  installWhisperConfig,
  itIfMp4,
  makeSpeechMp4,
  readFfmpegConfig,
  readWhisperConfig,
  restoreFfmpegConfig,
  restoreWhisperConfig,
} from "~~/test/test-utils/whisper";
import { buildAgent } from "../agent.js";

const DIMENSIONS = 8;
const originalWhisperConfig = readWhisperConfig();
const originalFfmpegConfig = readFfmpegConfig();

const MINIMAL_MP4_HEADER = MP4_HEADER_BYTES;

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
    | { messages: { role: string; content: unknown }[] }
    | undefined;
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

describe("buildAgent — plain video/mp4 File attachments", () => {
  it("skips a plain video/mp4 File when audio attachments are disabled", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      attachments: { audio: { enabled: false } },
    });

    await agent.complete({
      message: "watch",
      userId: "u-mp4-off",
      files: [makeFile("demo.mp4", "video/mp4", MINIMAL_MP4_HEADER)],
    });

    expect(userContent(fake)).toBe("watch");
    expect(libLog.warn).toHaveBeenCalledWith(
      { type: "audio", count: 1 },
      "Attachment type is disabled; skipping",
    );

    await agent.close();
  });

  it("skips a plain video/mp4 File cleanly without throwing when whisper is unconfigured", async () => {
    const state = readWhisperConfig();
    clearWhisperConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent(baseConfig());

      await agent.complete({
        message: "transcribe",
        userId: "u-mp4-nowhisper",
        files: [
          makeFile("demo.mp4", "video/mp4", MINIMAL_MP4_HEADER),
          makeFile("notes.txt", "text/plain", "context"),
        ],
      });

      expect(userContent(fake)).toBe(
        '<file name="notes.txt">\ncontext\n</file>\n\n[USER MESSAGE]\ntranscribe',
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

  it("skips a plain video/mp4 File with a warning when ffmpegBin is unconfigured", async () => {
    const whisperState = readWhisperConfig();
    const ffmpegState = readFfmpegConfig();
    installWhisperConfig();
    clearFfmpegConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent(baseConfig());

      await agent.complete({
        message: "transcribe",
        userId: "u-mp4-noffmpeg",
        files: [
          makeFile("demo.mp4", "video/mp4", MINIMAL_MP4_HEADER),
          makeFile("notes.txt", "text/plain", "context"),
        ],
      });

      expect(userContent(fake)).toBe(
        '<file name="notes.txt">\ncontext\n</file>\n\n[USER MESSAGE]\ntranscribe',
      );
      expect(libLog.warn).toHaveBeenCalledWith(
        { filename: "demo.mp4" },
        "ffmpeg is not configured; skipping MP4/M4A file",
      );

      await agent.close();
    } finally {
      restoreFfmpegConfig(ffmpegState);
      restoreWhisperConfig(whisperState);
    }
  });

  it("forwards audio maxBytes and allowedMimes for plain video/mp4 File uploads", async () => {
    const state = readWhisperConfig();
    installWhisperConfig();

    try {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);

      const byteCapped = await buildAgent({
        ...baseConfig(),
        attachments: { audio: { enabled: true, maxBytes: 8 } },
      });
      await expect(
        byteCapped.complete({
          message: "x",
          userId: "u-mp4-bytes",
          files: [makeFile("demo.mp4", "video/mp4", MINIMAL_MP4_HEADER)],
        }),
      ).rejects.toThrow(
        `Failed to parse 1 file(s): demo.mp4: Audio exceeds max size of 8 bytes (got ${String(MINIMAL_MP4_HEADER.byteLength)} bytes)`,
      );
      await byteCapped.close();

      const mimeRestricted = await buildAgent({
        ...baseConfig(),
        attachments: { audio: { enabled: true, allowedMimes: ["audio/wav"] } },
      });
      await expect(
        mimeRestricted.complete({
          message: "x",
          userId: "u-mp4-mime",
          files: [makeFile("demo.mp4", "video/mp4", MINIMAL_MP4_HEADER)],
        }),
      ).rejects.toThrow(
        'Failed to parse 1 file(s): demo.mp4: Unsupported audio format "audio/mp4" (allowed: audio/wav)',
      );
      await mimeRestricted.close();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("does not misclassify unsupported video MIME types as audio", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await expect(
      agent.complete({
        message: "x",
        userId: "u-mov",
        files: [makeFile("clip.mov", "video/quicktime", Buffer.from([1, 2]))],
      }),
    ).rejects.toThrow('"clip.mov" has an unsupported type: video/quicktime');

    await agent.close();
  });
});

describeIfMp4("buildAgent — live video/mp4 transcription", () => {
  let speechMp4: Buffer;

  beforeAll(async () => {
    installWhisperConfig();
    installFfmpegConfig();
    speechMp4 = await makeSpeechMp4(
      "the quick brown fox jumps over the lazy dog",
    );
  });

  afterAll(() => {
    restoreFfmpegConfig(originalFfmpegConfig);
    restoreWhisperConfig(originalWhisperConfig);
  });

  itIfMp4(
    "transcribes a plain video/mp4 File and persists the transcript part",
    async () => {
      const fake = streamFake([delta("ok", "stop")]);
      useStream(fake);
      const agent = await buildAgent(baseConfig());

      await agent.complete({
        message: "summarize the video",
        userId: "u-mp4-live",
        files: [makeFile("demo.mp4", "video/mp4", speechMp4)],
      });

      const content = userContent(fake);
      expect(typeof content).toBe("string");
      const text = content as string;

      expect(text.startsWith('<video_transcript name="demo.mp4">\n')).toBe(
        true,
      );
      expect(text.toLowerCase()).toContain("quick brown fox");
      expect(
        text.endsWith(
          "\n</video_transcript>\n\n[USER MESSAGE]\nsummarize the video",
        ),
      ).toBe(true);

      expect(await storedMessages()).toEqual([
        {
          role: "user",
          content: "summarize the video",
          parts: [
            {
              type: "text",
              text: text.slice(
                0,
                -"\n\n[USER MESSAGE]\nsummarize the video".length,
              ),
            },
          ],
        },
        { role: "assistant", content: "ok", parts: null },
      ]);

      await agent.close();
    },
  );
});

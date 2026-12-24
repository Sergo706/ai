import { Buffer } from "node:buffer";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createMcpToolset,
  type McpContentParserOptions,
} from "~/tools/mcp/index.js";
import { isToolMediaOutput, type ToolMediaOutput } from "~/tools/toolResult.js";
import { libLog } from "~~/test/test-utils/logger.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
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
} from "~~/test/test-utils/whisper.js";

const servers: McpServerHandle[] = [];

function track(handle: McpServerHandle): McpServerHandle {
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

function toBase64(data: Buffer | string): string {
  return Buffer.from(data).toString("base64");
}

function resource(
  uri: string,
  mimeType: string,
  data: Buffer | string,
): Record<string, unknown> {
  return {
    type: "resource",
    resource: { uri, mimeType, blob: toBase64(data) },
  };
}

function expectMediaOutput(value: unknown): ToolMediaOutput {
  expect(isToolMediaOutput(value)).toBe(true);
  return value as ToolMediaOutput;
}

async function callTool(
  content: readonly Record<string, unknown>[],
  contentParsers?: McpContentParserOptions,
): Promise<unknown> {
  const server = track(
    await startMcpServer({
      tools: [{ name: "tool", content }],
    }),
  );
  const toolset = await createMcpToolset([
    contentParsers === undefined
      ? { url: server.url }
      : { url: server.url, contentParsers },
  ]);

  try {
    const handler = toolset.specs[0].make({ userId: "u" });
    return await handler({}, { toolCallId: "c1", callIndex: 1, callTotal: 1 });
  } finally {
    await toolset.close();
  }
}

describe("[mcp] video/mp4 resource blobs", () => {
  it("drops a video/mp4 resource blob when the audio parser or master switch is disabled", async () => {
    const offAudio = await callTool(
      [
        { type: "text", text: "kept" },
        resource("file:///clips/demo.mp4", "video/mp4", "not-parsed"),
      ],
      { audio: { enabled: false } },
    );
    expect(isToolMediaOutput(offAudio)).toBe(false);
    expect(offAudio).toBe("kept");
    expect(libLog.warn).not.toHaveBeenCalled();

    const offMaster = await callTool(
      [
        { type: "text", text: "kept" },
        resource("file:///clips/demo.mp4", "video/mp4", "not-parsed"),
      ],
      { enabled: false },
    );
    expect(isToolMediaOutput(offMaster)).toBe(false);
    expect(offMaster).toBe("kept");
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("skips a video/mp4 resource blob with a warning when whisper is unconfigured", async () => {
    const state = readWhisperConfig();
    clearWhisperConfig();

    try {
      const output = await callTool([
        { type: "text", text: "kept" },
        resource("file:///clips/demo.mp4", "video/mp4", "fake-mp4"),
      ]);

      expect(isToolMediaOutput(output)).toBe(false);
      expect(output).toBe("kept");
      expect(libLog.warn).toHaveBeenCalledWith(
        { audio: 1 },
        "[mcp] whisper.cpp is not configured; skipping audio content blocks",
      );
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("skips video/mp4 resource blobs and audio/mp4 blocks with a warning when ffmpeg is unconfigured", async () => {
    const whisperState = readWhisperConfig();
    const ffmpegState = readFfmpegConfig();
    installWhisperConfig();
    clearFfmpegConfig();

    try {
      const output = await callTool([
        { type: "text", text: "kept" },
        resource("file:///clips/demo.mp4", "video/mp4", "fake-mp4"),
        { type: "audio", data: toBase64("fake-m4a"), mimeType: "audio/mp4" },
      ]);

      expect(isToolMediaOutput(output)).toBe(false);
      expect(output).toBe("kept");
      expect(libLog.warn).toHaveBeenCalledWith(
        { media: 2 },
        "[mcp] ffmpeg is not configured; skipping MP4/M4A content blocks",
      );
    } finally {
      restoreFfmpegConfig(ffmpegState);
      restoreWhisperConfig(whisperState);
    }
  });

  it("warns and skips corrupt bytes declared as video/mp4 instead of failing the call", async () => {
    const state = readWhisperConfig();
    const ffmpegState = readFfmpegConfig();
    installWhisperConfig();
    installFfmpegConfig();

    try {
      const output = await callTool([
        { type: "text", text: "before" },
        resource("file:///clips/bad.mp4", "video/mp4", "not a valid mp4"),
        { type: "text", text: "after" },
      ]);

      expect(isToolMediaOutput(output)).toBe(false);
      expect(output).toBe("before\nafter");
      expect(libLog.warn).toHaveBeenCalledWith(
        {
          filename: "audio",
          reason: "Unrecognized or non-audio binary format",
        },
        "[mcp] Skipped an audio content block",
      );
    } finally {
      restoreFfmpegConfig(ffmpegState);
      restoreWhisperConfig(state);
    }
  });

  it("does not route non-mp4 video resource blobs through the audio parser", async () => {
    const output = await callTool([
      { type: "text", text: "kept" },
      resource("file:///clips/demo.mov", "video/quicktime", "raw-mov"),
    ]);

    expect(isToolMediaOutput(output)).toBe(false);
    expect(output).toBe("kept");
    expect(libLog.warn).toHaveBeenCalledWith(
      {
        err: expect.any(Error) as Error,
        name: "demo.mov",
        mimeType: "video/quicktime",
      },
      "[mcp] Skipped an unparseable resource blob",
    );
  });
});

describeIfMp4("[mcp] live video/mp4 resource transcription", () => {
  let speechMp4: Buffer;
  let original = readWhisperConfig();
  let originalFfmpeg = readFfmpegConfig();

  beforeAll(async () => {
    original = readWhisperConfig();
    originalFfmpeg = readFfmpegConfig();
    installWhisperConfig();
    installFfmpegConfig();
    speechMp4 = await makeSpeechMp4(
      "the quick brown fox jumps over the lazy dog",
    );
  });

  afterAll(() => {
    restoreFfmpegConfig(originalFfmpeg);
    restoreWhisperConfig(original);
  });

  itIfMp4(
    "transcribes a video/mp4 resource blob in a tool response into a transcript part",
    async () => {
      const output = expectMediaOutput(
        await callTool(
          [
            { type: "text", text: "rendered clip" },
            resource("file:///clips/demo.mp4", "video/mp4", speechMp4),
          ],
          { audio: { enabled: true, fetchRemoteUrls: false } },
        ),
      );

      expect(output.content).toBe("rendered clip");
      expect(output.parts).toHaveLength(1);
      const part = output.parts?.[0];
      expect(part?.type).toBe("text");
      const text = part?.type === "text" ? part.text : "";
      expect(text.startsWith('<video_transcript name="audio">\n')).toBe(true);
      expect(text.toLowerCase()).toContain("quick brown fox");
      expect(text.endsWith("\n</video_transcript>")).toBe(true);
    },
  );

  itIfMp4(
    "transcribes a video/mp4 resource returned by readResource()",
    async () => {
      const server = track(
        await startMcpServer({
          tools: [],
          resources: [
            {
              uri: "file:///clips/demo.mp4",
              name: "demo.mp4",
              mimeType: "video/mp4",
            },
          ],
          resourceContents: {
            "file:///clips/demo.mp4": [
              {
                uri: "file:///clips/demo.mp4",
                mimeType: "video/mp4",
                blob: toBase64(speechMp4),
              },
            ],
          },
        }),
      );
      const toolset = await createMcpToolset([{ url: server.url }]);

      try {
        const res = await toolset.readResource("file:///clips/demo.mp4");
        expect(res.text.startsWith('<video_transcript name="audio">\n')).toBe(
          true,
        );
        expect(res.text.toLowerCase()).toContain("quick brown fox");
        expect(res.text.endsWith("\n</video_transcript>")).toBe(true);
      } finally {
        await toolset.close();
      }
    },
  );

  itIfMp4(
    "respects audio.allowedMimes on video/mp4 resource blobs",
    async () => {
      const output = await callTool(
        [resource("file:///clips/demo.mp4", "video/mp4", speechMp4)],
        { audio: { enabled: true, allowedMimes: ["audio/wav"] } },
      );

      expect(isToolMediaOutput(output)).toBe(false);
      expect(output).toBe("");
      expect(libLog.warn).toHaveBeenCalledWith(
        {
          filename: "audio",
          reason:
            'Unsupported audio format "audio/mp4" (allowed: audio/wav)',
        },
        "[mcp] Skipped an audio content block",
      );
    },
  );
});

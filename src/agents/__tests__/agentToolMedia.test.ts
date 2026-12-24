import type { Kysely } from "kysely";
import type { ChatCompletionMessageParam } from "openai/resources";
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
import { aiClients, getDb, getStorage } from "~/config/config.js";
import type { Database, MessageTrace } from "~/db/schema.js";
import { fromJson } from "~/db/utils.js";
import { clearRuns } from "~/runs/runRegistry.js";
import { toolResult } from "~/tools/toolResult.js";
import type { ToolSpec } from "~/tools/toolRegistry.js";
import { libLog } from "~~/test/test-utils/logger";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import {
  makeFile,
  makePdf,
  PNG_BYTES,
  toDataUri,
} from "~~/test/test-utils/media";
import { clearConfiguredCache, truncateAll } from "~~/test/test-utils/services";
import {
  completionOf,
  delta,
  embeddingFake,
  installEmbeddingFake,
  installStreamFake,
  routedFake,
  toolCallDelta,
} from "~~/test/test-utils/streamLlm";
import { toolPairingViolations } from "~~/test/test-utils/tools";
import {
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
const servers: McpServerHandle[] = [];

function track(server: McpServerHandle): McpServerHandle {
  servers.push(server);
  return server;
}

function messagesOf(
  body: Record<string, unknown>,
): ChatCompletionMessageParam[] {
  return (body as { messages: ChatCompletionMessageParam[] }).messages;
}

function toolContent(message: ChatCompletionMessageParam): string {
  expect(message.role).toBe("tool");
  if (typeof message.content !== "string") {
    throw new Error("Expected string content on tool message");
  }
  return message.content;
}

function makeToolSpec(
  name: string,
  handler: () => unknown,
  extra: Partial<ToolSpec> = {},
): ToolSpec {
  return {
    name,
    definitions: {
      type: "function",
      function: {
        name,
        description: `Tool ${name}`,
        parameters: { type: "object", properties: {} },
      },
    },
    make: () => handler,
    ...extra,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  clearRuns();
  db = getDb();
  await truncateAll(db, "sqlite");
  clearConfiguredCache(getStorage());
  installEmbeddingFake(aiClients("embedding"), embeddingFake(DIMENSIONS));
});

afterEach(async () => {
  clearRuns();
  for (const server of servers.splice(0)) await server.close();
});

describe("buildAgent — tool media persistence, replay, and model switching", () => {
  it("persists tool media parts in SQLite, replays them for vision turns, and strips images on a text-only turn", async () => {
    const pdf = await makePdf(["Quarterly revenue 99M"]);
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c1", "fetch_report", "{}", "tool_calls")],
        [delta("Revenue is 99M and chart looks green.", "stop")],
        [delta("Confirmed from history.", "stop")],
        [delta("Text-only follow up.", "stop")],
      ],
    });
    installStreamFake(aiClients(), fake);

    const agent = await buildAgent({
      model: {
        model: "gpt-4o",
        tools: {
          media: {
            images: { enabled: true, detail: "low" },
            documents: { enabled: true },
          },
        },
      },
      systemInstructions: "You inspect tool outputs.",
      conversation: { persist: true },
      tools: {
        specs: [
          makeToolSpec("fetch_report", () =>
            toolResult("report ready", {
              files: [
                {
                  type: "document",
                  source: {
                    data: pdf,
                    name: "q4.pdf",
                    mimeType: "application/pdf",
                  },
                },
                { type: "image", source: PNG_BYTES },
              ],
            }),
          ),
        ],
      },
    });

    try {
      const turn1 = await agent.complete({
        message: "Analyze Q4",
        userId: "u-media",
      });

      expect(turn1.text).toBe("Revenue is 99M and chart looks green.");
      expect(turn1.toolsUsed).toEqual(["fetch_report"]);


      const turn1Round2 = messagesOf(fake.streamed[1]);
      expect(toolPairingViolations(turn1Round2)).toEqual([]);
      const turn1ToolText = toolContent(turn1Round2[3]);
      expect(turn1ToolText).toContain("report ready");
      expect(turn1ToolText).toContain('<file name="q4.pdf">');
      expect(turn1ToolText).toContain("Quarterly revenue 99M");
      expect(turn1ToolText).toContain(
        '<image mimeType="image/png" bytes="70" />',
      );
      expect(turn1Round2[4]).toStrictEqual({
        role: "user",
        content: [
          {
            type: "text",
            text: "[Tool image output from round 1 from fetch_report. Inspect these images to continue your task:]",
          },
          {
            type: "image_url",
            image_url: {
              url: toDataUri("image/png", PNG_BYTES),
              detail: "low",
            },
          },
        ],
      });


      const assistantRow = await db
        .selectFrom("messages")
        .select(["content", "trace"])
        .where("role", "=", "assistant")
        .executeTakeFirstOrThrow();
      const storedTrace = fromJson<MessageTrace>(assistantRow.trace);
      expect(storedTrace?.steps).toHaveLength(1);
      expect(storedTrace?.steps[0].result).toBe("report ready");
      expect(storedTrace?.steps[0].parts).toHaveLength(3);
      expect(storedTrace?.steps[0].parts?.[2]).toStrictEqual({
        type: "image_url",
        image_url: { url: toDataUri("image/png", PNG_BYTES), detail: "low" },
      });


      await agent.complete({
        message: "Check the chart again",
        userId: "u-media",
        conversationId: turn1.conversationId,
      });

      const turn2Messages = messagesOf(fake.streamed[2]);
      expect(toolPairingViolations(turn2Messages)).toEqual([]);
      expect(turn2Messages.map((message) => message.role)).toEqual([
        "system",
        "user",
        "assistant",
        "tool",
        "user",
        "assistant",
        "user",
      ]);
      expect(toolContent(turn2Messages[3])).toContain("Quarterly revenue 99M");
      expect(turn2Messages[4]).toStrictEqual({
        role: "user",
        content: [
          {
            type: "text",
            text: "[Tool image output from fetch_report. Inspect these images to continue your task:]",
          },
          {
            type: "image_url",
            image_url: {
              url: toDataUri("image/png", PNG_BYTES),
              detail: "low",
            },
          },
        ],
      });

      await agent.complete({
        message: "Summarize in text only",
        userId: "u-media",
        conversationId: turn1.conversationId,
        model: {
          model: "deepseek-chat",
          tools: { media: { images: { enabled: false } } },
        },
      });

      const turn3Messages = messagesOf(fake.streamed[3]);
      expect(toolPairingViolations(turn3Messages)).toEqual([]);
      expect(JSON.stringify(turn3Messages)).not.toContain("image_url");
      expect(JSON.stringify(turn3Messages)).not.toContain("data:image/png");
      const turn3ToolText = toolContent(turn3Messages[3]);
      expect(turn3ToolText).toContain("Quarterly revenue 99M");
      expect(turn3ToolText).toContain(
        '<image mimeType="image/png" bytes="70" />',
      );
    } finally {
      await agent.close();
    }
  });

  it("wires real MCP binary image and CSV resource blobs end to end with default-off and opt-in vision", async () => {
    const server = track(
      await startMcpServer({
        tools: [
          {
            name: "snapshot",
            content: [
              { type: "text", text: "page captured" },
              {
                type: "image",
                data: PNG_BYTES.toString("base64"),
                mimeType: "image/png",
              },
              {
                type: "resource",
                resource: {
                  uri: "file:///data/metrics.csv",
                  mimeType: "text/csv",
                  blob: Buffer.from("metric,value\nlcp,1.2\n").toString(
                    "base64",
                  ),
                },
              },
            ],
          },
        ],
      }),
    );


    const textOnlyFake = routedFake({
      streams: [
        [toolCallDelta(0, "m1", "browser__snapshot", "{}", "tool_calls")],
        [delta("Metrics read.", "stop")],
      ],
    });
    installStreamFake(aiClients(), textOnlyFake);

    const textOnlyAgent = await buildAgent({
      model: { model: "deepseek-chat" },
      systemInstructions: "Check browser.",
      conversation: { persist: true },
      tools: { mcp: [{ namespace: "browser", url: server.url }] },
    });

    try {
      await textOnlyAgent.complete({ message: "check page", userId: "u-mcp" });
      const req2 = messagesOf(textOnlyFake.streamed[1]);
      expect(req2).toHaveLength(4);
      expect(req2[3]).toStrictEqual({
        role: "tool",
        tool_call_id: "m1",
        content:
          'page captured\n\n<image mimeType="image/png" bytes="70" />\n\n<file name="metrics.csv">\n| metric | value |\n| --- | --- |\n| lcp | 1.2 |\n\n</file>',
      });
      expect(JSON.stringify(req2)).not.toContain("data:image/png");
    } finally {
      await textOnlyAgent.close();
    }

    const visionFake = routedFake({
      streams: [
        [toolCallDelta(0, "m2", "browser__snapshot", "{}", "tool_calls")],
        [delta("Screenshot verified.", "stop")],
      ],
    });
    installStreamFake(aiClients(), visionFake);

    const visionAgent = await buildAgent({
      model: {
        model: "gpt-4o",
        tools: { media: { images: { enabled: true, detail: "high" } } },
      },
      systemInstructions: "Inspect browser.",
      conversation: { persist: true },
      tools: { mcp: [{ namespace: "browser", url: server.url }] },
    });

    try {
      const res = await visionAgent.complete({
        message: "inspect page",
        userId: "u-mcp-v",
      });
      expect(res.text).toBe("Screenshot verified.");

      const req2 = messagesOf(visionFake.streamed[1]);
      expect(req2).toHaveLength(5);
      expect(req2[4]).toStrictEqual({
        role: "user",
        content: [
          {
            type: "text",
            text: "[Tool image output from round 1 from browser__snapshot. Inspect these images to continue your task:]",
          },
          {
            type: "image_url",
            image_url: {
              url: toDataUri("image/png", PNG_BYTES),
              detail: "high",
            },
          },
        ],
      });
    } finally {
      await visionAgent.close();
    }
  });

  it("triggers persisted compaction on tool image tokens and summarizes tool text parts without base64", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c1", "capture", "{}", "tool_calls")],
        [delta("Looks sharp.", "stop")],
        [delta("Continued after compaction.", "stop")],
      ],
      completions: [
        completionOf(
          "Earlier tool captured a chart and notes.txt with key=42.",
        ),
      ],
    });
    installStreamFake(aiClients(), fake);

    const agent = await buildAgent({
      model: {
        model: "gpt-4o",
        tools: {
          media: {
            images: { enabled: true, detail: "high" },
            documents: { enabled: true },
          },
        },
      },
      systemInstructions: "Assistant.",
      conversation: { persist: true },
      compaction: {
        temperature: 0.1,
        maxTokens: 256,
        keepRecentMessages: 0,
        // One high-detail tool image (~765 tokens) pushes Turn 1 past 300 tokens.
        tokenThreshold: 300,
      },
      tools: {
        specs: [
          makeToolSpec("capture", () =>
            toolResult("ok", {
              files: [
                {
                  type: "document",
                  source: makeFile("notes.txt", "text/plain", "key=42"),
                },
                { type: "image", source: PNG_BYTES },
              ],
            }),
          ),
        ],
      },
    });

    try {
      const turn1 = await agent.complete({
        message: "capture",
        userId: "u-compact",
      });

      const turn2 = await agent.complete({
        message: "what did we find?",
        userId: "u-compact",
        conversationId: turn1.conversationId,
      });

      expect(turn2.text).toBe("Continued after compaction.");
      expect(fake.completed).toHaveLength(1);

      const summaryPrompt = (
        fake.completed[0].messages as { content: string }[]
      )[0].content;
      expect(summaryPrompt).toContain(
        '<file name="notes.txt">\nkey=42\n</file>',
      );
      expect(summaryPrompt).toContain(
        '<image mimeType="image/png" bytes="70" />',
      );
      expect(summaryPrompt).toContain(
        "[image attachment: detail=high, ~765 tokens; image content is not included in this text summary]",
      );
      expect(summaryPrompt).not.toContain("data:image/png");

      if (turn1.conversationId === undefined) {
        throw new Error("Expected conversationId from turn 1");
      }
      const convRow = await db
        .selectFrom("conversations")
        .select(["compacted_summary", "compacted_through_message_id"])
        .where("id", "=", turn1.conversationId)
        .executeTakeFirstOrThrow();
      expect(convRow.compacted_summary).toBe(
        "Earlier tool captured a chart and notes.txt with key=42.",
      );
      expect(typeof convRow.compacted_through_message_id).toBe("number");
      expect(convRow.compacted_through_message_id).toBeGreaterThan(0);
    } finally {
      await agent.close();
    }
  });

  it("persists tool media parts inside managed runs via persistChatRun", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c1", "snap", "{}", "tool_calls")],
        [delta("Run done.", "stop")],
      ],
    });
    installStreamFake(aiClients(), fake);

    const agent = await buildAgent({
      model: {
        model: "gpt-4o",
        tools: { media: { images: { enabled: true, detail: "low" } } },
      },
      systemInstructions: "Managed agent.",
      conversation: { persist: true },
      runs: { kind: "chat", name: "visionRun" },
      tools: {
        specs: [
          makeToolSpec("snap", () =>
            toolResult("shot", {
              files: [{ type: "image", source: PNG_BYTES }],
            }),
          ),
        ],
      },
    });

    try {
      const result = await agent.complete({
        message: "snap it",
        userId: "u-run",
        runId: "run-media-1",
      });

      expect(result.runId).toBe("run-media-1");
      expect(result.text).toBe("Run done.");

      const runRow = await db
        .selectFrom("runs")
        .select(["status", "partial"])
        .where("id", "=", "run-media-1")
        .executeTakeFirstOrThrow();
      expect(runRow.status).toBe("finished");
      const partial = fromJson<{ text: string; trace: MessageTrace }>(
        runRow.partial as { text: string; trace: MessageTrace } | null,
      );
      expect(partial?.trace.steps[0].parts).toStrictEqual([
        { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
        {
          type: "image_url",
          image_url: { url: toDataUri("image/png", PNG_BYTES), detail: "low" },
        },
      ]);
      expect(libLog.error).not.toHaveBeenCalled();
    } finally {
      await agent.close();
    }
  });
});

describeIfWhisper("buildAgent — tool audio transcription end to end", () => {
  let speech: Buffer;

  beforeAll(async () => {
    installWhisperConfig();
    speech = await makeSpeechWav("the quick brown fox jumps over the lazy dog");
  });

  afterAll(() => {
    restoreWhisperConfig(originalWhisperConfig);
  });

  itIfWhisper(
    "transcribes tool-returned audio, persists it in trace.parts, and replays it on turn 2",
    async () => {
      const fake = routedFake({
        streams: [
          [toolCallDelta(0, "a1", "record", "{}", "tool_calls")],
          [delta("Heard the fox phrase.", "stop")],
          [delta("Replayed transcript.", "stop")],
        ],
      });
      installStreamFake(aiClients(), fake);

      const agent = await buildAgent({
        model: {
          model: "gpt-4o",
          tools: { media: { audio: { enabled: true } } },
        },
        systemInstructions: "Listen to audio tools.",
        conversation: { persist: true },
        tools: {
          specs: [
            makeToolSpec("record", () =>
              toolResult("clip saved", {
                files: [
                  {
                    type: "audio",
                    source: makeFile("voice.wav", "audio/wav", speech),
                  },
                ],
              }),
            ),
          ],
        },
      });

      try {
        const turn1 = await agent.complete({
          message: "transcribe clip",
          userId: "u-audio-tool",
        });

        const round2Text = toolContent(messagesOf(fake.streamed[1])[3]);
        expect(round2Text).toContain("clip saved");
        expect(round2Text).toContain('<video_transcript name="voice.wav">');
        expect(round2Text.toLowerCase()).toContain("quick brown fox");

        await agent.complete({
          message: "repeat what it said",
          userId: "u-audio-tool",
          conversationId: turn1.conversationId,
        });

        const turn2Text = toolContent(messagesOf(fake.streamed[2])[3]);
        expect(turn2Text).toContain('<video_transcript name="voice.wav">');
        expect(turn2Text.toLowerCase()).toContain("quick brown fox");
      } finally {
        await agent.close();
      }
    },
  );
});

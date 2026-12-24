import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it, vi } from "vitest";
import type { StoredToolStep } from "~/db/schema";
import { toolResult } from "~/tools/toolResult";
import type { AgentEvent, ToolLoopOptions } from "~/types/ToolExecutionTypes";
import {
  GIF_BYTES,
  JPEG_BYTES,
  makeImagePart,
  PNG_BYTES,
  toDataUri,
  WEBP_BYTES,
} from "~~/test/test-utils/media";
import { delta, routedFake, toolCallDelta } from "~~/test/test-utils/streamLlm";
import {
  makeBaseMessages,
  makeLoopContext,
  parseToolError,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import { runToolRounds } from "../runRounds";

const snapATool = {
  type: "function" as const,
  function: { name: "snap_a", parameters: { type: "object", properties: {} } },
};

const snapBTool = {
  type: "function" as const,
  function: { name: "snap_b", parameters: { type: "object", properties: {} } },
};

function messagesOf(
  body: Record<string, unknown>,
): ChatCompletionMessageParam[] {
  return (body as { messages: ChatCompletionMessageParam[] }).messages;
}

function loopOptions(
  client: unknown,
  overrides: Partial<ToolLoopOptions> = {},
): ToolLoopOptions {
  return {
    client: client as never,
    model: "vision-model",
    messages: makeBaseMessages("inspect frames"),
    availableTools: [snapATool, snapBTool],
    tools: {
      temperature: 0.1,
      maxTokens: 1_000,
      maxRounds: 5,
      maxCalls: 20,
    },
    chat: { temperature: 0.4, maxTokens: 500 },
    stream: true,
    ...overrides,
  };
}

describe("runToolRounds — tool media delivery and caps", () => {
  it("keeps text-only models safe by default: no wire image_url and no base64 in trace or preview", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c1", "snap_a", "{}", "tool_calls")],
        [delta("done", "stop")],
      ],
    });
    const steps: StoredToolStep[] = [];
    const events: AgentEvent[] = [];

    await runToolRounds(
      loopOptions(fake.client, {
        handlers: {
          snap_a: () =>
            toolResult("captured", {
              parts: [
                {
                  type: "text",
                  text: '<image mimeType="image/png" bytes="70" />',
                },
                makeImagePart(PNG_BYTES, { detail: "low" }),
              ],
            }),
        },
        emit: (event) => {
          events.push(event);
        },
        onToolResult: (step) => {
          steps.push(step);
        },
      }),
    );

    const secondMessages = messagesOf(fake.streamed[1]);
    expect(secondMessages).toHaveLength(4);
    expect(secondMessages[3]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: 'captured\n\n<image mimeType="image/png" bytes="70" />',
    });
    expect(JSON.stringify(secondMessages)).not.toContain("data:image/png");
    expect(toolPairingViolations(secondMessages)).toEqual([]);

    expect(steps).toHaveLength(1);
    expect(steps[0].result).toBe("captured");
    expect(steps[0].parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
    ]);

    const toolEnd = events.find((event) => event.type === "tool_end");
    expect(toolEnd?.type).toBe("tool_end");
    if (toolEnd?.type === "tool_end") {
      expect(toolEnd.preview).toBe(
        'captured\n\n<image mimeType="image/png" bytes="70" />',
      );
      expect(toolEnd.preview).not.toContain("data:image/png");
    }
  });

  it("batches images from parallel tool calls into one synthetic user message after all tool replies", async () => {
    const fake = routedFake({
      streams: [
        [
          toolCallDelta(0, "c1", "snap_a", "{}"),
          toolCallDelta(1, "c2", "snap_b", "{}", "tool_calls"),
        ],
        [delta("both inspected", "stop")],
      ],
    });
    const steps: StoredToolStep[] = [];

    await runToolRounds(
      loopOptions(fake.client, {
        tools: {
          temperature: 0.1,
          maxTokens: 1_000,
          maxRounds: 5,
          maxCalls: 20,
          media: { images: { enabled: true, detail: "low" } },
        },
        handlers: {
          snap_a: () =>
            toolResult("frame A", {
              files: [{ type: "image", source: PNG_BYTES }],
            }),
          snap_b: () =>
            toolResult("frame B", {
              files: [{ type: "image", source: JPEG_BYTES }],
            }),
        },
        onToolResult: (step) => {
          steps.push(step);
        },
      }),
    );

    const secondMessages = messagesOf(fake.streamed[1]);
    expect(secondMessages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(secondMessages[3]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: 'frame A\n\n<image mimeType="image/png" bytes="70" />',
    });
    expect(secondMessages[4]).toStrictEqual({
      role: "tool",
      tool_call_id: "c2",
      content: 'frame B\n\n<image mimeType="image/jpeg" bytes="12" />',
    });
    expect(secondMessages[5]).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 1 from snap_a, snap_b. Inspect these images to continue your task:]",
        },
        {
          type: "image_url",
          image_url: { url: toDataUri("image/png", PNG_BYTES), detail: "low" },
        },
        {
          type: "image_url",
          image_url: {
            url: toDataUri("image/jpeg", JPEG_BYTES),
            detail: "low",
          },
        },
      ],
    });
    expect(toolPairingViolations(secondMessages)).toEqual([]);

    expect(steps.map((step) => step.name)).toEqual(["snap_a", "snap_b"]);
    expect(steps[0].result).toBe("frame A");
    expect(steps[0].parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      {
        type: "image_url",
        image_url: { url: toDataUri("image/png", PNG_BYTES), detail: "low" },
      },
    ]);
    expect(steps[1].parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/jpeg" bytes="12" />' },
      {
        type: "image_url",
        image_url: { url: toDataUri("image/jpeg", JPEG_BYTES), detail: "low" },
      },
    ]);
  });

  it("enforces maxImagesPerRound, reports omitted count, and persists only kept images", async () => {
    const fake = routedFake({
      streams: [
        [
          toolCallDelta(0, "c1", "snap_a", "{}"),
          toolCallDelta(1, "c2", "snap_b", "{}", "tool_calls"),
        ],
        [delta("ok", "stop")],
      ],
    });
    const steps: StoredToolStep[] = [];

    await runToolRounds(
      loopOptions(fake.client, {
        tools: {
          temperature: 0.1,
          maxTokens: 1_000,
          maxRounds: 5,
          maxCalls: 20,
          media: {
            images: {
              enabled: true,
              detail: "auto",
              maxImagesPerRound: 2,
              maxImagesPerTurn: 8,
            },
          },
        },
        handlers: {
          snap_a: () =>
            toolResult("pair 1", {
              files: [
                { type: "image", source: PNG_BYTES },
                { type: "image", source: JPEG_BYTES },
              ],
            }),
          snap_b: () =>
            toolResult("pair 2", {
              files: [
                { type: "image", source: GIF_BYTES },
                { type: "image", source: WEBP_BYTES },
              ],
            }),
        },
        onToolResult: (step) => {
          steps.push(step);
        },
      }),
    );

    const mediaMsg = messagesOf(fake.streamed[1])[5];
    expect(mediaMsg).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 1 from snap_a (2 additional image(s) omitted by the image cap). Inspect these images to continue your task:]",
        },
        makeImagePart(PNG_BYTES),
        makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg" }),
      ],
    });

    // Call 1 kept both its images; call 2 kept only its text markers.
    expect(
      steps[0].parts?.filter((part) => part.type === "image_url"),
    ).toHaveLength(2);
    expect(steps[1].parts).toStrictEqual([
      {
        type: "text",
        text: `<image mimeType="image/gif" bytes="${String(GIF_BYTES.byteLength)}" />`,
      },
      {
        type: "text",
        text: `<image mimeType="image/webp" bytes="${String(WEBP_BYTES.byteLength)}" />`,
      },
    ]);
  });

  it("hard-caps both in-flight delivery and trace persistence at maxImagesPerTurn across rounds", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c1", "snap_a", "{}", "tool_calls")],
        [toolCallDelta(0, "c2", "snap_a", "{}", "tool_calls")],
        [toolCallDelta(0, "c3", "snap_a", "{}", "tool_calls")],
        [delta("finished", "stop")],
      ],
    });
    const steps: StoredToolStep[] = [];
    let call = 0;

    await runToolRounds(
      loopOptions(fake.client, {
        tools: {
          temperature: 0.1,
          maxTokens: 1_000,
          maxRounds: 5,
          maxCalls: 20,
          media: {
            images: {
              enabled: true,
              maxImagesPerRound: 4,
              maxImagesPerTurn: 3,
            },
          },
        },
        handlers: {
          snap_a: () => {
            call += 1;
            if (call === 1) {
              return toolResult("r1", {
                files: [
                  { type: "image", source: PNG_BYTES },
                  { type: "image", source: JPEG_BYTES },
                ],
              });
            }
            if (call === 2) {
              return toolResult("r2", {
                files: [
                  { type: "image", source: GIF_BYTES },
                  { type: "image", source: WEBP_BYTES },
                ],
              });
            }
            return toolResult("r3", {
              files: [{ type: "image", source: PNG_BYTES }],
            });
          },
        },
        onToolResult: (step) => {
          steps.push(step);
        },
      }),
    );

    // Round 1: 2 of 2 kept (remaining turn budget: 1).
    const afterRound1 = messagesOf(fake.streamed[1]);
    expect(afterRound1.at(-1)).toMatchObject({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 1 from snap_a. Inspect these images to continue your task:]",
        },
        makeImagePart(PNG_BYTES),
        makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg" }),
      ],
    });

    // Round 2: only 1 of 2 kept due to turn budget; 1 omitted reported.
    const afterRound2 = messagesOf(fake.streamed[2]);
    expect(afterRound2.at(-1)).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 2 from snap_a (1 additional image(s) omitted by the image cap). Inspect these images to continue your task:]",
        },
        makeImagePart(GIF_BYTES, { mimeType: "image/gif" }),
      ],
    });

    // Round 3: turn budget is 0 -> no synthetic user message appended, marker stays in tool message.
    const afterRound3 = messagesOf(fake.streamed[3]);
    expect(afterRound3.at(-1)).toStrictEqual({
      role: "tool",
      tool_call_id: "c3",
      content: 'r3\n\n<image mimeType="image/png" bytes="70" />',
    });
    expect(toolPairingViolations(afterRound3)).toEqual([]);

    const persistedImageCounts = steps.map(
      (step) =>
        (step.parts ?? []).filter((part) => part.type === "image_url").length,
    );
    expect(persistedImageCounts).toEqual([2, 1, 0]);
  });

  it("keeps tool pairing valid when maxCalls cuts a round short while an earlier call returned an image", async () => {
    const fake = routedFake({
      streams: [
        [
          toolCallDelta(0, "c1", "snap_a", "{}"),
          toolCallDelta(1, "c2", "snap_b", "{}", "tool_calls"),
        ],
      ],
    });
    const snapB = vi.fn(() => "unused");

    const result = await runToolRounds(
      loopOptions(fake.client, {
        tools: {
          temperature: 0.1,
          maxTokens: 1_000,
          maxRounds: 3,
          maxCalls: 1,
          media: { images: { enabled: true } },
        },
        handlers: {
          snap_a: () =>
            toolResult("first", {
              files: [{ type: "image", source: PNG_BYTES }],
            }),
          snap_b: snapB,
        },
      }),
    );

    expect(snapB).not.toHaveBeenCalled();
    const finalMessages = result.finalRequest?.messages ?? [];
    expect(toolPairingViolations(finalMessages)).toEqual([]);
    expect(finalMessages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
      "system",
    ]);
    expect(parseToolError(finalMessages[4].content).code).toBe(
      "CALL_LIMIT_EXCEEDED",
    );
  });

  it("drops older rounds' mediaMessage under tools.context compaction while keeping text markers", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c1", "snap_a", "{}", "tool_calls")],
        [toolCallDelta(0, "c2", "snap_b", "{}", "tool_calls")],
        [delta("done", "stop")],
      ],
    });

    await runToolRounds(
      loopOptions(fake.client, {
        tools: {
          temperature: 0.1,
          maxTokens: 1_000,
          maxRounds: 5,
          maxCalls: 20,
          context: makeLoopContext({
            // Two high-detail images (~765 each = ~1530) exceed 1300,
            // while one pruned round (marker only) + one kept round fits.
            contextWindow: 1_300,
            keepRecentRounds: 1,
          }),
          media: { images: { enabled: true, detail: "high" } },
        },
        handlers: {
          snap_a: () =>
            toolResult("r1", {
              files: [{ type: "image", source: PNG_BYTES }],
            }),
          snap_b: () =>
            toolResult("r2", {
              files: [{ type: "image", source: JPEG_BYTES }],
            }),
        },
      }),
    );

    const thirdMessages = messagesOf(fake.streamed[2]);
    expect(toolPairingViolations(thirdMessages)).toEqual([]);
    // Round 0 mediaMessage dropped, round 0 marker kept; round 1 mediaMessage kept.
    expect(thirdMessages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "user",
    ]);
    expect(thirdMessages[3]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: 'r1\n\n<image mimeType="image/png" bytes="70" />',
    });
    expect(thirdMessages[6]).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 2 from snap_b. Inspect these images to continue your task:]",
        },
        makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg", detail: "high" }),
      ],
    });
  });
});

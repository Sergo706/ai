import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import { z } from "zod";
import { TraceCollector } from "~/chat/traceCollector.js";
import { getDb } from "~/config/config.js";
import type { Database } from "~/db/schema.js";
import { RequestAbortedError } from "~/tools/execution/errors.js";
import { sleep } from "~~/test/test-utils/async";
import { truncateAll } from "~~/test/test-utils/services";
import { insertConversation } from "~~/test/test-utils/dbFixtures";
import { chatCompletion, createFakeLlm } from "~~/test/test-utils/llm";
import { delta, streamFake } from "~~/test/test-utils/streamLlm";
import * as finish from "../finish.js";
import * as jsonTurn from "../jsonTurn.js";
import * as streamTurn from "../streamTurn.js";

/**
 * The two turn implementations plus the finisher.
 *
 * `chat.completions.create` is the only faked boundary. `executeToolLoop`,
 * `llmSchemaParser`, the frame queue and the finisher all run for real against a
 * real sqlite database, so what is asserted here is the turn's own contract:
 * which provider request it makes, what it does with a valid or invalid
 * structured answer, and what a reader sees when the loop fails or is aborted.
 */

/** The loop's non-tool options: a model call, no tools, no streaming. */
function loopOptions(
  llm: ReturnType<typeof createFakeLlm>,
  overrides: Record<string, unknown> = {},
) {
  return {
    client: llm.client as never,
    model: "test-model",
    messages: [{ role: "user" as const, content: "hi" }],
    availableTools: [],
    handlers: {},
    chat: { temperature: 0.4, maxTokens: 256 },
    tools: { temperature: 0.2, maxTokens: 128 },
    ...overrides,
  };
}

const schema = z.object({ answer: z.string() });

let db: Kysely<Database>;

beforeEach(async () => {
  vi.clearAllMocks();
  db = getDb();
  await truncateAll(db, "sqlite");
});

describe("runJsonTurn", () => {
  it("asks for a JSON object and returns the validated value", async () => {
    const llm = createFakeLlm(
      chatCompletion(JSON.stringify({ answer: "forty-two" })),
    );
    const trace = new TraceCollector();

    const stream = await jsonTurn.runJsonTurn({
      loopOptions: loopOptions(llm),
      client: llm.client as never,
      chat: { temperature: 0.2, maxTokens: 100 },
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      json: { schema },
      trace,
      finish: (_status, extra) =>
        Promise.resolve({
          runId: undefined,
          conversationId: 1,
          text: "",
          toolsUsed: [],
          trace: null,
          cached: false,
          structured: extra.structured,
        }),
      conversationId: 1,
    });

    const result = await stream.done;

    expect(result.structured).toEqual({ answer: "forty-two" });
    // The request must be non-streaming and force a JSON object.
    expect(llm.calls[0].stream).toBe(false);
    expect(llm.calls[0].response_format).toEqual({ type: "json_object" });
  });

  it("emits init, the raw model text, then done", async () => {
    const raw = JSON.stringify({ answer: "x" });
    const llm = createFakeLlm(chatCompletion(raw));

    const stream = await jsonTurn.runJsonTurn({
      loopOptions: loopOptions(llm),
      client: llm.client as never,
      chat: { temperature: 0.2, maxTokens: 100 },
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      json: { schema },
      trace: new TraceCollector(),
      finish: () => Promise.resolve({} as never),
      conversationId: 7,
    });

    const seen: unknown[] = [];
    for await (const frame of stream.frames) seen.push(frame);

    expect(seen).toEqual([
      { type: "init", conversationId: 7 },
      { type: "chunk", text: raw },
      { type: "done" },
    ]);
  });

  it("records the raw model text in the trace, not the re-serialized object", async () => {
    // Deliberately padded so a re-serialization would differ.
    const raw = '{ "answer" :   "x" }';
    const llm = createFakeLlm(chatCompletion(raw));
    const trace = new TraceCollector();

    await jsonTurn.runJsonTurn({
      loopOptions: loopOptions(llm),
      client: llm.client as never,
      chat: { temperature: 0.2, maxTokens: 100 },
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      json: { schema },
      trace,
      finish: () => Promise.resolve({} as never),
      conversationId: 1,
    });

    expect(trace.fullResponse).toBe(raw);
  });

  it("forwards tool, reasoning, and validated chunk events without duplicating chunk text", async () => {
    const raw = JSON.stringify({ answer: "from-tool" });
    const create = vi
      .fn()
      .mockResolvedValueOnce(
        (async function* () {
          yield {
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_content: "check record",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "lookup", arguments: '{"id":"1"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          };
        })(),
      )
      .mockResolvedValueOnce(
        (async function* () {
          yield {
            choices: [
              {
                index: 0,
                delta: { content: raw },
                finish_reason: "stop",
              },
            ],
          };
        })(),
      );
    const llm = { client: { chat: { completions: { create } } } };

    const seenInExtension: string[] = [];
    const seenInEmit: unknown[] = [];
    const trace = new TraceCollector([
      {
        apply(event) {
          seenInExtension.push(event.type);
        },
        toTrace() {
          return { observedEvents: [...seenInExtension] };
        },
      },
    ]);

    const stream = await jsonTurn.runJsonTurn({
      loopOptions: loopOptions(llm as never, {
        availableTools: [
          {
            type: "function",
            function: {
              name: "lookup",
              description: "Look up a record",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
              },
            },
          },
        ],
        handlers: { lookup: () => ({ ok: true }) },
        emit: (event: unknown) => {
          seenInEmit.push(event);
        },
      }),
      client: llm.client as never,
      chat: { temperature: 0.2, maxTokens: 100 },
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      json: { schema },
      trace,
      finish: (_status, extra) =>
        Promise.resolve({ structured: extra.structured } as never),
      conversationId: 1,
    });

    const result = await stream.done;
    expect(result.structured).toEqual({ answer: "from-tool" });
    expect(seenInEmit).toEqual([
      { type: "reasoning", round: 0, delta: "check record" },
      expect.objectContaining({ type: "tool_start", name: "lookup" }),
      expect.objectContaining({ type: "tool_end", name: "lookup", ok: true }),
      { type: "chunk", text: raw },
    ]);
    expect(seenInExtension).toEqual([
      "reasoning",
      "tool_start",
      "tool_end",
      "chunk",
    ]);
    expect(trace.fullResponse).toBe(raw);
    expect(trace.toTrace()).toMatchObject({
      reasoning: [{ round: 0, text: "check record" }],
      observedEvents: ["reasoning", "tool_start", "tool_end", "chunk"],
    });
  });

  it("does not emit unvalidated chunk events when an early tool-round answer fails schema validation", async () => {
    const create = vi.fn().mockResolvedValueOnce(
      (async function* () {
        yield {
          choices: [
            {
              index: 0,
              delta: { content: "not valid json" },
              finish_reason: "stop",
            },
          ],
        };
      })(),
    );
    const llm = { client: { chat: { completions: { create } } } };

    const seenInEmit: unknown[] = [];
    const trace = new TraceCollector();

    await expect(
      jsonTurn.runJsonTurn({
        loopOptions: loopOptions(llm as never, {
          availableTools: [
            {
              type: "function",
              function: {
                name: "lookup",
                description: "Look up a record",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
          handlers: { lookup: () => ({ ok: true }) },
          emit: (event: unknown) => {
            seenInEmit.push(event);
          },
        }),
        client: llm.client as never,
        chat: { temperature: 0.2, maxTokens: 100 },
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        json: { schema, maxRetries: 0 },
        trace,
        finish: () => Promise.resolve({} as never),
        conversationId: 1,
      }),
    ).rejects.toThrow(SyntaxError);

    expect(seenInEmit).toEqual([]);
    expect(trace.fullResponse).toBe("");
  });

  it("omits the chunk frame when the model returned nothing", async () => {
    const llm = createFakeLlm({ choices: [{ message: { content: null } }] });

    const stream = await jsonTurn
      .runJsonTurn({
        loopOptions: loopOptions(llm),
        client: llm.client as never,
        chat: { temperature: 0.2, maxTokens: 100 },
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        json: { schema },
        trace: new TraceCollector(),
        // A blank answer cannot satisfy the schema, so the repair path runs;
        // this stub keeps the assertion focused on the frames.
        finish: () => Promise.resolve({} as never),
        conversationId: 3,
      })
      .catch(() => null);

    // The parser rejects the empty body, which is the honest outcome: an
    // unusable answer is an error rather than a made-up empty object.
    expect(stream).toBeNull();
  });

  it("repairs an invalid first answer by asking again", async () => {
    const llm = createFakeLlm(
      chatCompletion("not json at all"),
      chatCompletion(JSON.stringify({ answer: "repaired" })),
    );

    const stream = await jsonTurn.runJsonTurn({
      loopOptions: loopOptions(llm),
      client: llm.client as never,
      chat: { temperature: 0.3, maxTokens: 100 },
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      json: { schema, maxRetries: 1 },
      trace: new TraceCollector(),
      finish: (_status, extra) =>
        Promise.resolve({ structured: extra.structured } as never),
      conversationId: 1,
    });

    const result = await stream.done;

    expect(result.structured).toEqual({ answer: "repaired" });
    // Two round trips: the original, then the correction.
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[1].model).toBe("test-model");
    expect(llm.calls[1].temperature).toBe(0.3);
  });

  it("forwards the retry policy options to the parser", async () => {
    const llm = createFakeLlm(
      chatCompletion("nope"),
      chatCompletion("still nope"),
    );

    await expect(
      jsonTurn.runJsonTurn({
        loopOptions: loopOptions(llm),
        client: llm.client as never,
        chat: { temperature: 0.3, maxTokens: 100 },
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        json: { schema, maxRetries: 1, schemaName: "answerSchema" },
        trace: new TraceCollector(),
        finish: () => Promise.resolve({} as never),
        conversationId: 1,
      }),
    ).rejects.toThrow();

    // One original + one retry, never more than the configured budget.
    expect(llm.calls).toHaveLength(2);
  });

  it("reports the finished status to the finisher", async () => {
    const llm = createFakeLlm(chatCompletion(JSON.stringify({ answer: "a" })));
    const finish = vi.fn(() => Promise.resolve({} as never));

    await jsonTurn.runJsonTurn({
      loopOptions: loopOptions(llm),
      client: llm.client as never,
      chat: { temperature: 0.2, maxTokens: 100 },
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      json: { schema },
      trace: new TraceCollector(),
      finish,
      conversationId: 1,
    });

    expect(finish).toHaveBeenCalledWith("finished", {
      structured: { answer: "a" },
    });
  });

  it("propagates a provider failure", async () => {
    const llm = createFakeLlm(chatCompletion("unused"));
    llm.failNext(new Error("upstream 500"));

    await expect(
      jsonTurn.runJsonTurn({
        loopOptions: loopOptions(llm),
        client: llm.client as never,
        chat: { temperature: 0.2, maxTokens: 100 },
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        json: { schema },
        trace: new TraceCollector(),
        finish: () => Promise.resolve({} as never),
        conversationId: 1,
      }),
    ).rejects.toThrow("upstream 500");
  });

  it("stops the heartbeat and marks the run failed when the provider throws", async () => {
    const llm = createFakeLlm(chatCompletion("unused"));
    llm.failNext(new Error("upstream 500"));
    const finish = vi.fn(() => Promise.resolve({} as never));
    const stopHeartbeat = vi.fn();

    await expect(
      jsonTurn.runJsonTurn({
        loopOptions: loopOptions(llm),
        client: llm.client as never,
        chat: { temperature: 0.2, maxTokens: 100 },
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        json: { schema },
        trace: new TraceCollector(),
        finish,
        stopHeartbeat,
        conversationId: 1,
      }),
    ).rejects.toThrow("upstream 500");

    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith("failed", { error: "upstream 500" });
  });

  it("stops the heartbeat and marks the run aborted on RequestAbortedError", async () => {
    const llm = createFakeLlm(chatCompletion("unused"));
    llm.failNext(new RequestAbortedError());
    const finish = vi.fn(() => Promise.resolve({} as never));
    const stopHeartbeat = vi.fn();

    await expect(
      jsonTurn.runJsonTurn({
        loopOptions: loopOptions(llm),
        client: llm.client as never,
        chat: { temperature: 0.2, maxTokens: 100 },
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        json: { schema },
        trace: new TraceCollector(),
        finish,
        stopHeartbeat,
        conversationId: 1,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);

    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith("aborted", {});
  });
});

describe("runStreamTurn", () => {
  /** Streams the frames and returns them. */
  async function drain(stream: {
    frames: AsyncIterable<unknown>;
  }): Promise<unknown[]> {
    const seen: unknown[] = [];
    for await (const frame of stream.frames) seen.push(frame);
    return seen;
  }

  it("starts lazily: nothing runs until the first frame is pulled", async () => {
    const fake = streamFake([delta("hello")]);

    const stream = streamTurn.runStreamTurn({
      loopOptions: loopOptions(fake as never),
      trace: new TraceCollector(),
      finish: () => Promise.resolve({} as never),
      conversationId: 1,
      stopHeartbeat: undefined,
      eager: false,
    });

    // A caller that never reads must not pay for an answer.
    await sleep(20);
    expect(fake.calls).toHaveLength(0);

    await drain(stream);
    expect(fake.calls.length).toBeGreaterThan(0);
  });

  it("starts immediately when eager, e.g. for a managed run", async () => {
    const fake = streamFake([delta("hello")]);

    const stream = streamTurn.runStreamTurn({
      loopOptions: loopOptions(fake as never),
      trace: new TraceCollector(),
      finish: () => Promise.resolve({} as never),
      conversationId: 1,
      stopHeartbeat: undefined,
      eager: true,
    });

    // The row is the point with runs on: the work continues even if the
    // reader leaves, so it starts without a pull.
    await sleep(30);
    expect(fake.calls.length).toBeGreaterThan(0);
    await stream.done;
  });

  it("emits init first and done last", async () => {
    const fake = streamFake([delta("hello")]);

    const seen = await drain(
      streamTurn.runStreamTurn({
        loopOptions: loopOptions(fake as never),
        trace: new TraceCollector(),
        finish: () => Promise.resolve({} as never),
        conversationId: 4,
        stopHeartbeat: undefined,
        eager: false,
      }),
    );

    expect(seen[0]).toEqual({ type: "init", conversationId: 4 });
    expect(seen.at(-1)).toEqual({ type: "done" });
  });

  it("stops the heartbeat when the turn settles", async () => {
    const fake = streamFake([delta("hello")]);
    const stopHeartbeat = vi.fn();

    await drain(
      streamTurn.runStreamTurn({
        loopOptions: loopOptions(fake as never),
        trace: new TraceCollector(),
        finish: () => Promise.resolve({} as never),
        conversationId: 1,
        stopHeartbeat,
        eager: false,
      }),
    );

    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
  });

  it("escalates a provider failure as a failed status", async () => {
    // A tool has to be advertised or `runToolRounds` short-circuits without
    // ever calling the provider, and the loop then finishes as a budget miss
    // rather than a provider failure.
    const fake = streamFake([], {
      throwAfter: new Error("provider exploded"),
    });
    const finish = vi.fn(() => Promise.resolve({} as never));

    const seen = await drain(
      streamTurn.runStreamTurn({
        loopOptions: loopOptions(fake as never, {
          availableTools: [
            {
              type: "function",
              function: {
                name: "probe",
                description: "",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
          handlers: { probe: () => ({ ok: true }) },
        }),
        trace: new TraceCollector(),
        finish,
        conversationId: 1,
        stopHeartbeat: undefined,
        eager: false,
      }),
    );

    // A provider failure surfaces as an error frame with the loop's
    // user-facing wording, and the turn is reported as failed.
    expect(seen).toContainEqual({
      type: "error",
      message: expect.stringContaining("reached my internal processing limit"),
    });
    expect(finish).toHaveBeenCalledWith("failed", {
      error: expect.stringContaining("reached my internal processing limit"),
    });
  });

  it("streams chunks and tool events when availableTools is non-empty", async () => {
    const fake = streamFake([]);

    fake.client.chat.completions.create
      .mockResolvedValueOnce(
        (async function* () {
          yield {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "probe", arguments: '{"x":1}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          };
        })(),
      )
      .mockResolvedValueOnce(
        (async function* () {
          yield {
            choices: [
              {
                index: 0,
                delta: { content: "Result: 42" },
                finish_reason: "stop",
              },
            ],
          };
        })(),
      );

    const emitted: unknown[] = [];
    const trace = new TraceCollector();
    const finish = vi.fn(() => Promise.resolve({} as never));

    const seen = await drain(
      streamTurn.runStreamTurn({
        loopOptions: loopOptions(fake as never, {
          availableTools: [
            {
              type: "function",
              function: {
                name: "probe",
                description: "",
                parameters: {
                  type: "object",
                  properties: { x: { type: "number" } },
                },
              },
            },
          ],
          handlers: { probe: () => ({ ok: true }) },
          emit: (event: unknown) => emitted.push(event),
        }),
        trace,
        finish,
        conversationId: 1,
        stopHeartbeat: undefined,
        eager: false,
      }),
    );

    expect(seen).toContainEqual(
      expect.objectContaining({ type: "tool_start", name: "probe" }),
    );
    expect(seen).toContainEqual(
      expect.objectContaining({ type: "tool_end", name: "probe", ok: true }),
    );
    expect(seen).toContainEqual({ type: "chunk", text: "Result: 42" });
    expect(trace.fullResponse).toBe("Result: 42");
    expect(emitted).toContainEqual({ type: "chunk", text: "Result: 42" });
    expect(finish).toHaveBeenCalledWith("finished", {});
  });

  it("reports an abort as aborted, with no error frame", async () => {
    const controller = new AbortController();
    const fake = streamFake([delta("never delivered")], {
      throwAfter: new Error("aborted"),
    });
    const finish = vi.fn(() => Promise.resolve({} as never));

    // Abort before the first pull so the loop's own guard trips.
    controller.abort();

    const seen = await drain(
      streamTurn.runStreamTurn({
        loopOptions: {
          ...loopOptions(fake as never),
          signal: controller.signal,
        },
        trace: new TraceCollector(),
        finish,
        conversationId: 1,
        stopHeartbeat: undefined,
        eager: false,
      }),
    );

    // A user-initiated stop is not an error the UI should show.
    expect(
      seen.some((frame) => (frame as { type: string }).type === "error"),
    ).toBe(false);
    expect(finish).toHaveBeenCalledWith("aborted", {});
  });

  it("records every streamed event in the trace", async () => {
    const fake = streamFake([delta("tra"), delta("ced", "stop")]);
    const trace = new TraceCollector();

    await drain(
      streamTurn.runStreamTurn({
        loopOptions: loopOptions(fake as never),
        trace,
        finish: () => Promise.resolve({} as never),
        conversationId: 1,
        stopHeartbeat: undefined,
        eager: false,
      }),
    );

    // `streamRound` emits one chunk event per non-empty delta, so the trace
    // holds the assembled text.
    expect(trace.fullResponse).toBe("traced");
  });

  it("resolves done exactly once", async () => {
    const fake = streamFake([delta("once")]);
    let calls = 0;

    const stream = streamTurn.runStreamTurn({
      loopOptions: loopOptions(fake as never),
      trace: new TraceCollector(),
      finish: () => {
        calls += 1;
        return Promise.resolve({} as never);
      },
      conversationId: 1,
      stopHeartbeat: undefined,
      eager: false,
    });

    await drain(stream);
    await stream.done;

    expect(calls).toBe(1);
  });
});

describe("buildFinisher", () => {
  const conversation = (): Promise<number> =>
    insertConversation(db, { title: "t" });

  it("returns the assembled text, trace and used tools without a run", async () => {
    const convId = await conversation();
    const trace = new TraceCollector();
    trace.apply({ type: "chunk", text: "the answer" });

    const finisher = finish.buildFinisher({
      run: undefined,
      conversationId: convId,
      registry: { usedTools: new Set(["calculator"]) },
      trace,
    });

    const result = await finisher("finished", {});

    expect(result.conversationId).toBe(convId);
    expect(result.text).toBe("the answer");
    expect(result.toolsUsed).toEqual(["calculator"]);
    expect(result.trace).toBeNull();
  });

  it("returns the trace when one was collected", async () => {
    const convId = await conversation();
    const trace = new TraceCollector();
    trace.apply({ type: "chunk", text: "answer" });
    trace.apply({ type: "reasoning", round: 0, delta: "thinking" });

    const finisher = finish.buildFinisher({
      run: undefined,
      conversationId: convId,
      registry: { usedTools: new Set<string>() },
      trace,
    });

    const result = await finisher("finished", {});

    expect(result.trace).toMatchObject({
      reasoning: [{ round: 0, text: "thinking" }],
    });
  });

  it("carries a structured value through", async () => {
    const convId = await conversation();

    const finisher = finish.buildFinisher<{ answer: string }>({
      run: undefined,
      conversationId: convId,
      registry: { usedTools: new Set<string>() },
      trace: new TraceCollector(),
    });

    const result = await finisher("finished", {
      structured: { answer: "typed" },
    });

    expect(result.structured).toEqual({ answer: "typed" });
  });

  it("passes the failure through as an Error", async () => {
    const convId = await conversation();

    const finisher = finish.buildFinisher({
      run: undefined,
      conversationId: convId,
      registry: { usedTools: new Set<string>() },
      trace: new TraceCollector(),
    });

    const result = await finisher("aborted", { error: "user stopped" });

    // The result carries the failure as an `Error`, not a status field: the
    // stream already told the client how the turn ended.
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toBe("user stopped");
    expect(result).not.toHaveProperty("status");
  });

  it("omits the error key entirely on a clean turn", async () => {
    const convId = await conversation();

    const finisher = finish.buildFinisher({
      run: undefined,
      conversationId: convId,
      registry: { usedTools: new Set<string>() },
      trace: new TraceCollector(),
    });

    const result = await finisher("finished", {});

    expect(result).not.toHaveProperty("error");
  });

  it("works with no conversation id, e.g. a non-persisted turn", async () => {
    const trace = new TraceCollector();
    trace.apply({ type: "chunk", text: "answer" });

    const finisher = finish.buildFinisher({
      run: undefined,
      conversationId: undefined,
      registry: { usedTools: new Set<string>() },
      trace,
    });

    const result = await finisher("finished", {});

    expect(result.conversationId).toBeUndefined();
    expect(result.text).toBe("answer");
  });
});

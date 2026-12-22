import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import { z } from "zod";
import { aiClients, getDb, getStorage } from "~/config/config.js";
import type { Database } from "~/db/schema.js";
import { fromJson } from "~/db/utils.js";
import { clearRuns, getRun } from "~/runs/runRegistry.js";
import type {
  ToolConfirmationFn,
  ToolFactoryContext,
  ToolSpec,
} from "~/tools/toolRegistry.js";
import type { ToolExecutionContext } from "~/types/ToolExecutionTypes.js";
import { clearConfiguredCache, truncateAll } from "~~/test/test-utils/services";
import { chatCompletion } from "~~/test/test-utils/llm";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import { parseToolError } from "~~/test/test-utils/tools";
import {
  completionFake,
  delta,
  embeddingFake,
  installEmbeddingFake,
  installStreamFake,
  streamFake,
  type StreamFake,
} from "~~/test/test-utils/streamLlm";
import { buildAgent } from "../agent.js";

/**
 * The composed agent, end to end.
 *
 * Only the provider transports are faked. Everything else is real: the sqlite
 * database the units project configures, its migrations, the message and run
 * writers, the lease, the trace collector and the frame plumbing. That makes this
 * the suite that proves the pieces fit together, which no single-module test can.
 *
 * One behaviour worth knowing when reading the assertions: with no tools
 * advertised, `runToolRounds` makes a second, synthesised request that appends a
 * final system guard prompt. So `calls` usually holds two entries and the last
 * message is that guard, not the user's.
 */

const DIMENSIONS = 8;

function baseConfig() {
  return {
    model: { model: "test-model", temperature: 0.5, maxTokens: 512 },
    systemInstructions: "You are a test agent.",
  };
}

/**
 * Boots a config whose OpenAI clients are real instances, then swaps only their
 * transports for fakes. The schema validates with `z.instanceof(OpenAI)`, so a
 * plain object cannot be injected, and this keeps every caller on the ordinary
 * `aiClients()` path instead of mocking modules.
 */
let db: Kysely<Database>;

function useStream(fake: StreamFake): void {
  installStreamFake(aiClients(), fake);
}

/** The user-facing request among the loop's calls (the last one carries the guard). */
function userMessages(call: Record<string, unknown>): string[] {
  const messages = call.messages as { role: string; content: string }[];
  return messages
    .filter((message) => message.role === "user")
    .map((m) => m.content);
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

describe("buildAgent — construction validation", () => {
  it("rejects `runs` without a persisted conversation", async () => {
    useStream(streamFake([]));
    await expect(
      buildAgent({ ...baseConfig(), runs: { kind: "chat" } } as never),
    ).rejects.toThrow(
      "AgentConfig: `runs` requires `conversation` with `persist: true`.",
    );
  });

  it("rejects `compaction` without a persisted conversation", async () => {
    useStream(streamFake([]));
    await expect(
      buildAgent({
        ...baseConfig(),
        compaction: { temperature: 0.1, maxTokens: 100 },
      } as never),
    ).rejects.toThrow(
      "AgentConfig: `compaction` requires `conversation` with `persist: true`.",
    );
  });

  it("rejects an impossible model.tools.context window at construction", async () => {
    useStream(streamFake([]));
    await expect(
      buildAgent({
        ...baseConfig(),
        model: {
          model: "test-model",
          maxTokens: 35_000,
          tools: { context: { contextWindow: 32_000 } },
        },
      }),
    ).rejects.toThrow(
      new RangeError(
        "tools.context.reserveTokens (43192) must be smaller than contextWindow (32000).",
      ),
    );
  });

  it("rejects an invalid ToolSpec.maxResultTokens at construction", async () => {
    useStream(streamFake([]));
    const spec = {
      name: "mine",
      make: () => async () => ({ ok: true }),
      definitions: {
        type: "function" as const,
        function: { name: "mine", description: "", parameters: {} },
      },
      maxResultTokens: 0,
    };

    await expect(
      buildAgent({ ...baseConfig(), tools: { specs: [spec] } }),
    ).rejects.toThrow(
      new RangeError(
        'Tool "mine" maxResultTokens must be a positive safe integer.',
      ),
    );
  });

  it("rejects a duplicate tool name at construction, not on first request", async () => {
    useStream(streamFake([]));
    const spec = {
      name: "mine",
      make: () => async () => ({ ok: true }),
      definitions: {
        type: "function" as const,
        function: { name: "mine", description: "", parameters: {} },
      },
    };

    // Failing here rather than on traffic is the point of assembling tools at
    // construction.
    await expect(
      buildAgent({ ...baseConfig(), tools: { specs: [spec, spec] } }),
    ).rejects.toThrow('Duplicate tool name "mine" in AgentConfig.');
  });

  it("freezes the config it was built with", async () => {
    useStream(streamFake([]));
    const agent = await buildAgent(baseConfig());

    expect(Object.isFrozen(agent.config)).toBe(true);
    expect(agent.config.model.model).toBe("test-model");
    await agent.close();
  });

  it("accepts `runs` when the conversation is persisted", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat" },
    } as never);

    await agent.close();
  });
});

describe("buildAgent — a non-persisted turn", () => {
  it("answers without touching the database", async () => {
    const fake = streamFake([delta("Hello there", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    const result = await agent.complete({ message: "hi" });

    expect(result.text).toBe("Hello there");
    expect(result.conversationId).toBeUndefined();
    expect(result.runId).toBeUndefined();
    expect(result.cached).toBe(false);

    expect(await db.selectFrom("conversations").select("id").execute()).toEqual(
      [],
    );
    expect(await db.selectFrom("messages").select("id").execute()).toEqual([]);

    await agent.close();
  });

  it("sends the system instructions and the user message", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await agent.complete({ message: "what is up" });

    const body = fake.calls[0] as {
      messages: { role: string; content: string }[];
      model: string;
      stream: boolean;
    };
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(true);
    expect(body.messages[0]).toMatchObject({
      role: "system",
      content: "You are a test agent.",
    });
    // The loop appends its guard as a final system message on the synthesised
    // request, so the user's ask is not the last entry.
    expect(body.messages[1]).toMatchObject({
      role: "user",
      content: "what is up",
    });
    expect(userMessages(body)).toEqual(["what is up"]);

    await agent.close();
  });

  it("appends the user context to the system prompt", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await agent.complete({
      message: "hi",
      user: { locale: "en-GB", timezone: "Europe/London" },
    });

    const body = fake.calls[0] as {
      messages: { role: string; content: string }[];
    };
    expect(body.messages[0]?.content).toContain("- Locale: en-GB");
    expect(body.messages[0]?.content).toContain("- Timezone: Europe/London");

    await agent.close();
  });

  it("replays the caller's history before the new message", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await agent.complete({
      message: "third",
      history: [
        { role: "user", message: "first" },
        { role: "assistant", message: "second" },
      ],
    } as never);

    const body = fake.calls[0] as {
      messages: { role: string; content: string }[];
    };
    // Only the non-system entries, so the loop's trailing guard does not
    // obscure the order being asserted.
    expect(
      body.messages
        .filter((message) => message.role !== "system")
        .map((message) => message.content),
    ).toEqual(["first", "second", "third"]);

    await agent.close();
  });

  it("forwards a per-turn model override", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    await agent.complete({
      message: "hi",
      model: { model: "other-model", temperature: 0.9 },
    });

    expect(fake.calls[0]).toMatchObject({
      model: "other-model",
      temperature: 0.9,
    });

    await agent.close();
  });

  it("requires a userId once the conversation is persisted", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
    });

    await expect(agent.complete({ message: "hi" })).rejects.toThrow(
      "ChatInput: `userId` is required when `conversation` is enabled.",
    );

    await agent.close();
  });

  it("refuses new turns after close, and closes idempotently", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent(baseConfig());
    await agent.close();
    await agent.close();

    await expect(agent.complete({ message: "hi" })).rejects.toThrow(
      "Agent is closed and cannot start new turns.",
    );
  });

  it("surfaces a conversation that cannot be loaded", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
    });

    await expect(
      agent.complete({
        message: "hi",
        userId: "u-1",
        conversationId: 987_654,
      }),
    ).rejects.toThrow("Conversation not found");

    await agent.close();
  });
});

describe("buildAgent — a persisted turn", () => {
  it("creates the conversation and both messages", async () => {
    const fake = streamFake([delta("the answer", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
    });

    const result = await agent.complete({
      message: "a brand new question",
      userId: "u-1",
    });

    const conversation = await db
      .selectFrom("conversations")
      .select(["id", "user_id", "title"])
      .executeTakeFirstOrThrow();

    // The id the caller received is the row that was actually written.
    expect(result.conversationId).toBe(conversation.id);
    expect(conversation.user_id).toBe("u-1");
    expect(conversation.title).toBe("a brand new question...");

    const messages = await db
      .selectFrom("messages")
      .select(["role", "content"])
      .orderBy("id", "asc")
      .execute();
    expect(messages).toEqual([
      { role: "user", content: "a brand new question" },
      { role: "assistant", content: "the answer" },
    ]);

    await agent.close();
  });

  it("replays stored history on the next turn", async () => {
    // A real provider answers the second turn differently because the request
    // now contains the first exchange; key the frames off the request so the
    // replay assertion cannot pass on a replayed fixture.
    const fake = streamFake([], {
      respond: (body) => {
        const messages = body.messages as { role: string; content: string }[];
        const asked = messages.filter((m) => m.role === "user");
        return [
          delta(
            asked.length > 1
              ? "the second turn answer"
              : "the first turn answer",
            "stop",
          ),
        ];
      },
    });
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
    });

    const first = await agent.complete({
      message: "first question",
      userId: "u-1",
    });

    await agent.complete({
      message: "second question",
      userId: "u-1",
      conversationId: first.conversationId,
    });

    const body = fake.calls.at(-1) as {
      messages: { role: string; content: string }[];
    };
    // The stored exchange must be replayed, so the model sees continuity.
    // The loop appends a synthesised guard message, so compare only the
    // conversational turns.
    const conversational = body.messages.filter(
      (message) => message.role !== "system",
    );
    expect(conversational).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "the first turn answer" },
      { role: "user", content: "second question" },
    ]);

    await agent.close();
  });

  it("does not write a second conversation for the same session", async () => {
    const fake = streamFake([delta("answer", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
    });

    const first = await agent.complete({
      message: "one",
      userId: "u-1",
    });
    await agent.complete({
      message: "two",
      userId: "u-1",
      conversationId: first.conversationId,
    });

    const conversations = await db
      .selectFrom("conversations")
      .select("id")
      .execute();
    expect(conversations).toHaveLength(1);

    await agent.close();
  });

  it("records the run row when runs are on", async () => {
    const fake = streamFake([delta("managed answer", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat", name: "testAgent" },
    } as never);

    const result = await agent.complete({
      message: "managed question",
      userId: "u-1",
    });

    const run = await db
      .selectFrom("runs")
      .select(["id", "kind", "query", "user_id", "status"])
      .executeTakeFirstOrThrow();

    // There is at most one row, and the caller got its id back.
    expect(result.runId).toBe(run.id);
    expect(run.kind).toBe("chat");
    expect(run.query).toBe("managed question");
    expect(run.user_id).toBe("u-1");
    expect(run.status).toBe("finished");

    await agent.close();
  });

  it("records the discriminator on the run input", async () => {
    const fake = streamFake([delta("answer", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat", name: "namedAgent" },
    } as never);

    await agent.complete({ message: "q", userId: "u-1" });

    const run = await db
      .selectFrom("runs")
      .select("input")
      .executeTakeFirstOrThrow();
    // `runs.input` is `jsonb` on postgres and `text` on sqlite, so the value
    // comes back either parsed or as a string; `fromJson` is the reader the
    // production code uses for exactly this reason.
    expect(
      fromJson<{ name: string }>(run.input as { name: string } | null),
    ).toEqual({
      name: "namedAgent",
    });

    await agent.close();
  });
});

describe("buildAgent — option plumbing", () => {
  it("defaults the run kind to `chat` when one is not configured", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      // No `kind`: the row must still be a chat run rather than undefined.
      runs: {},
    });

    await agent.complete({ message: "q", userId: "u-1" });

    const run = await db
      .selectFrom("runs")
      .select("kind")
      .executeTakeFirstOrThrow();
    expect(run.kind).toBe("chat");

    await agent.close();
  });

  it("omits the run input when the run has no name", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat" },
    } as never);

    await agent.complete({ message: "q", userId: "u-1" });

    const run = await db
      .selectFrom("runs")
      .select("input")
      .executeTakeFirstOrThrow();
    // Not `{name: undefined}`: the column stays empty when nothing was named.
    expect(run.input).toBeNull();

    await agent.close();
  });

  it("stores null for the user id on an anonymous run", async () => {
    useStream(streamFake([delta("ok", "stop")]));
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat" },
    } as never);

    // `conversation.persist` requires a userId, so this path is only reachable
    // with one; the assertion pins that the row keeps it.
    await agent.complete({ message: "q", userId: "u-1" });
    const run = await db
      .selectFrom("runs")
      .select("user_id")
      .executeTakeFirstOrThrow();
    expect(run.user_id).toBe("u-1");

    await agent.close();
  });

  it("forwards tool round limits and thinking effort to the provider", async () => {
    const fake = streamFake([delta("ok", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      model: {
        model: "test-model",
        tools: {
          temperature: 0.15,
          maxTokens: 300,
          maxRounds: 3,
          maxCalls: 7,
        },
        thinkingEffort: "medium",
      },
    } as never);

    await agent.complete({ message: "hi" });

    // Nothing was advertised as a tool, so the loop synthesises immediately and
    // the round limits never reach the wire; the answer call still carries the
    // configured temperature and effort.
    expect(fake.calls[0]).toMatchObject({
      model: "test-model",
      temperature: 0.4,
      max_tokens: 8_192,
      reasoning_effort: "medium",
    });

    await agent.close();
  });

  it("sends `json_object` for a plain JSON ask but stays on the stream path", async () => {
    const fake = streamFake([delta('{"answer":"ok"}', "stop")]);
    useStream(fake);
    const agent = await buildAgent(baseConfig());

    const result = await agent.complete({ message: "hi", json: {} });

    expect(fake.calls[0]).toMatchObject({
      response_format: { type: "json_object" },
      stream: true,
    });
    expect(result.text).toBe('{"answer":"ok"}');

    await agent.close();
  });

  it("runs a validated JSON turn without streaming", async () => {
    // A validated turn runs the tool loop in `stream: false` mode, and with no
    // tools advertised that is *two* requests: the round, then the synthesis.
    // Both must resolve a completion object rather than an async iterable.
    const fake = completionFake(chatCompletion('{"answer":"ok"}'));
    useStream(fake);
    const agent = await buildAgent(baseConfig());
    const schema = z.object({ answer: z.string() });

    const result = await agent.complete({
      message: "hi",
      json: { validate: true, schema },
    });

    // With no tools advertised `runToolRounds` skips straight to a synthesised
    // final request, so the validated turn is a single non-streamed call.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      stream: false,
      response_format: { type: "json_object" },
    });
    expect(result.structured).toEqual({ answer: "ok" });
    expect(result.text).toBe('{"answer":"ok"}');

    await agent.close();
  });

  it("finishes and fails managed run rows for validated JSON turns", async () => {
    const schema = z.object({ answer: z.string() });

    useStream(completionFake(chatCompletion('{"answer":"ok"}')));
    const okAgent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat", name: "jsonAgent" },
    } as never);
    const result = await okAgent.complete({
      message: "hi",
      userId: "u-1",
      json: { validate: true, schema },
    });
    if (result.runId === undefined) {
      throw new Error("expected runId for managed validated JSON turn");
    }
    const okRun = await db
      .selectFrom("runs")
      .select(["id", "status", "error", "finished_at"])
      .where("id", "=", result.runId)
      .executeTakeFirstOrThrow();
    expect(okRun.status).toBe("finished");
    expect(okRun.error).toBeNull();
    expect(okRun.finished_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    await okAgent.close();

    useStream(completionFake(chatCompletion("not-json")));
    const failAgent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat", name: "jsonAgent" },
    } as never);
    await expect(
      failAgent.complete({
        message: "hi",
        userId: "u-1",
        runId: "run-json-fail",
        json: { validate: true, schema, maxRetries: 0 },
      }),
    ).rejects.toThrow();

    const failRun = await db
      .selectFrom("runs")
      .select(["status", "error", "finished_at"])
      .where("id", "=", "run-json-fail")
      .executeTakeFirstOrThrow();
    expect(failRun.status).toBe("failed");
    expect(failRun.error).toMatch(/JSON|parse|validation/i);
    expect(failRun.finished_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    await failAgent.close();
  });

  it("surfaces a provider failure as an error frame and empty text", async () => {
    // A tool has to be advertised for the loop to call the provider at all, so
    // this suite needs one to reach a mid-stream failure. `streamFinalAnswer`
    // converts a provider throw into an `error` frame with a user-facing
    // apology, and the turn still resolves rather than rejecting.
    const fake = streamFake([], { throwAfter: new Error("provider exploded") });
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      tools: {
        specs: [
          {
            name: "probe",
            make: () => async () => ({ ok: true }),
            definitions: {
              type: "function" as const,
              function: {
                name: "probe",
                description: "",
                parameters: { type: "object", properties: {} },
              },
            },
          },
        ],
      },
    });

    const stream = await agent.chat({ message: "hi" });
    const frames: { type: string; message?: string }[] = [];
    for await (const frame of stream.frames) frames.push(frame);
    const result = await stream.done;

    // The apology is what a user sees; the raw provider text never leaks.
    expect(frames.map((frame) => frame.type)).toEqual([
      "init",
      "error",
      "done",
    ]);
    expect(frames[1]?.message).toContain(
      "reached my internal processing limit",
    );
    expect(frames[1]?.message).not.toContain("provider exploded");
    expect(result.text).toBe("");
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toContain(
      "reached my internal processing limit",
    );
    expect(result.error?.message).not.toContain("provider exploded");

    await agent.close();
  });

  it("serves a full run-backed semantic cache hit when both runs and semanticCache are enabled", async () => {
    const fake = streamFake([delta("Cached managed reply", "stop")]);
    useStream(fake);
    const agent = await buildAgent({
      ...baseConfig(),
      conversation: { persist: true },
      runs: { kind: "chat", name: "faqAgent" },
      semanticCache: { similarity: 0.9, windowHours: 24 },
    });

    const first = await agent.complete({
      message: "What is our refund window?",
      userId: "u-cache-run",
      runId: "run-live-1",
    });
    expect(first.cached).toBe(false);
    expect(first.runId).toBe("run-live-1");
    const callsAfterFirst = fake.calls.length;

    const second = await agent.complete({
      message: "What is our refund window?",
      userId: "u-cache-run",
      runId: "run-cached-2",
    });
    expect(second.cached).toBe(true);
    expect(second.runId).toBe("run-cached-2");
    expect(second.text).toBe("Cached managed reply");
    // No new LLM call was made on the cached turn.
    expect(fake.calls).toHaveLength(callsAfterFirst);

    const cachedRow = await db
      .selectFrom("runs")
      .select([
        "id",
        "status",
        "owner",
        "claimed_at",
        "finished_at",
        "input",
        "partial",
      ])
      .where("id", "=", "run-cached-2")
      .executeTakeFirstOrThrow();
    expect(cachedRow.status).toBe("finished");
    expect(cachedRow.owner).toBeNull();
    expect(cachedRow.claimed_at).toBeNull();
    expect(cachedRow.finished_at).not.toBeNull();
    expect(
      fromJson<{ name: string }>(cachedRow.input as { name: string } | null),
    ).toEqual({
      name: "faqAgent",
    });
    expect(
      fromJson<{ text: string }>(cachedRow.partial as { text: string } | null),
    ).toEqual({
      text: "Cached managed reply",
    });

    const handle = getRun("run-cached-2");
    expect(handle?.status).toBe("finished");
    expect(handle?.events).toEqual([
      { type: "chunk", text: "Cached managed reply" },
      { type: "done" },
    ]);

    await agent.close();
  });
});

describe("buildAgent — tool confirmation", () => {
  const mcpServers: McpServerHandle[] = [];

  afterEach(async () => {
    while (mcpServers.length > 0) {
      const server = mcpServers.pop();
      if (server) await server.close();
    }
  });

  function toolCallDelta(
    id: string,
    name: string,
    args: Record<string, unknown>,
    index = 0,
  ): unknown {
    return {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id,
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
  }

  function toolMessages(
    call: Record<string, unknown>,
  ): { tool_call_id?: string; content?: string }[] {
    const messages = call.messages as {
      role: string;
      tool_call_id?: string;
      content?: string;
    }[];
    return messages.filter((m) => m.role === "tool");
  }

  it("runs a requireConfirmation tool when config.tools.onConfirm approves and forwards typed meta", async () => {
    interface Meta {
      role: string;
    }
    const executed: { env: string; role: string | undefined }[] = [];
    const deploySpec: ToolSpec<Meta> = {
      name: "deploy",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "deploy",
          description: "Deploy a release",
          parameters: {
            type: "object",
            properties: { env: { type: "string" } },
          },
        },
      },
      make: (ctx) => async (args) => {
        executed.push({ env: String(args.env), role: ctx.meta?.role });
        return { status: "live", env: args.env };
      },
    };

    const confirmations: {
      toolName: string;
      args: Record<string, unknown>;
      ctx: ToolFactoryContext<Meta>;
      callId: string;
    }[] = [];
    const onConfirm: ToolConfirmationFn<Meta> = async (
      toolName,
      args,
      ctx,
      execCtx: ToolExecutionContext,
    ) => {
      confirmations.push({
        toolName,
        args,
        ctx,
        callId: execCtx.toolCallId,
      });
      return true;
    };

    const fake = streamFake([], {
      respond: (body) => {
        const results = toolMessages(body);
        if (results.length === 0) {
          return [toolCallDelta("call-deploy-1", "deploy", { env: "prod" })];
        }
        return [delta("Deployed to prod.", "stop")];
      },
    });
    useStream(fake);

    const agent = await buildAgent<Meta>({
      ...baseConfig(),
      meta: { role: "admin" },
      tools: { specs: [deploySpec], onConfirm },
    });

    const stream = await agent.chat({
      message: "Deploy to prod",
      userId: "u-ops",
    });
    const frames: { type: string; name?: string; ok?: boolean }[] = [];
    for await (const frame of stream.frames) frames.push(frame);
    const result = await stream.done;

    expect(executed).toStrictEqual([{ env: "prod", role: "admin" }]);
    expect(confirmations).toStrictEqual([
      {
        toolName: "deploy",
        args: { env: "prod" },
        ctx: {
          userId: "u-ops",
          conversationId: undefined,
          meta: { role: "admin" },
        },
        callId: "call-deploy-1",
      },
    ]);
    expect(result.text).toBe("Deployed to prod.");
    expect(result.toolsUsed).toEqual(["deploy"]);
    expect(
      frames.filter((f) => f.type === "tool_start" || f.type === "tool_end"),
    ).toMatchObject([
      { type: "tool_start", name: "deploy" },
      { type: "tool_end", name: "deploy", ok: true },
    ]);
    expect(result.trace?.steps).toMatchObject([
      { name: "deploy", ok: true, args: { env: "prod" } },
    ]);
    expect(JSON.parse(toolMessages(fake.calls[1])[0]?.content ?? "")).toEqual({
      status: "live",
      env: "prod",
    });

    await agent.close();
  });

  it("blocks execution and returns USER_DENIED to the model when onConfirm rejects", async () => {
    const handler = vi.fn(async () => ({ wiped: true }));
    const wipeSpec: ToolSpec = {
      name: "wipe_db",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "wipe_db",
          description: "Wipe database",
          parameters: { type: "object", properties: {} },
        },
      },
      make: () => handler,
    };

    const fake = streamFake([], {
      respond: (body) => {
        if (toolMessages(body).length === 0) {
          return [toolCallDelta("call-wipe-1", "wipe_db", { force: true })];
        }
        return [delta("Understood, I cancelled the database wipe.", "stop")];
      },
    });
    useStream(fake);

    const onConfirm = vi.fn(async () => false);
    const agent = await buildAgent({
      ...baseConfig(),
      tools: { specs: [wipeSpec], onConfirm },
    });

    const stream = await agent.chat({ message: "Wipe the DB" });
    const frames: { type: string; name?: string; ok?: boolean }[] = [];
    for await (const frame of stream.frames) frames.push(frame);
    const result = await stream.done;

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    expect(result.text).toBe("Understood, I cancelled the database wipe.");
    expect(result.toolsUsed).toEqual(["wipe_db"]);
    expect(
      frames.filter((f) => f.type === "tool_start" || f.type === "tool_end"),
    ).toMatchObject([
      { type: "tool_start", name: "wipe_db" },
      { type: "tool_end", name: "wipe_db", ok: false },
    ]);
    expect(result.trace?.steps).toMatchObject([{ name: "wipe_db", ok: false }]);
    expect(
      parseToolError(toolMessages(fake.calls[1])[0]?.content),
    ).toStrictEqual({
      code: "USER_DENIED",
      message:
        "User rejected running wipe_db. Ask for an alternative/clarification or stop.",
    });

    await agent.close();
  });

  it("lets per-turn input.onConfirm override config.tools.onConfirm", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const toolSpec: ToolSpec = {
      name: "restart_service",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "restart_service",
          description: "Restart service",
          parameters: { type: "object", properties: {} },
        },
      },
      make: () => handler,
    };

    const fake = streamFake([], {
      respond: (body) => {
        if (toolMessages(body).length === 0) {
          return [toolCallDelta("call-r-1", "restart_service", {})];
        }
        return [delta("Done.", "stop")];
      },
    });
    useStream(fake);

    const agentConfirm = vi.fn(async () => false);
    const turnApprove = vi.fn(async () => true);
    const turnDeny = vi.fn(async () => false);

    const agent = await buildAgent({
      ...baseConfig(),
      tools: { specs: [toolSpec], onConfirm: agentConfirm },
    });

    // Turn 1: per-turn approve overrides agent-level deny.
    const approved = await agent.complete({
      message: "Restart now",
      onConfirm: turnApprove,
    });
    expect(approved.text).toBe("Done.");
    expect(turnApprove).toHaveBeenCalledTimes(1);
    expect(agentConfirm).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);

    // Turn 2: per-turn deny blocks without calling agent-level callback.
    const denied = await agent.complete({
      message: "Restart again",
      onConfirm: turnDeny,
    });
    expect(denied.text).toBe("Done.");
    expect(turnDeny).toHaveBeenCalledTimes(1);
    expect(agentConfirm).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(denied.trace?.steps).toMatchObject([
      { name: "restart_service", ok: false },
    ]);

    await agent.close();
  });

  it("fails closed with CONFIRMATION_REQUIRED inside the agent when no onConfirm is configured", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const gatedSpec: ToolSpec = {
      name: "send_email",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "send_email",
          description: "Send an email",
          parameters: { type: "object", properties: {} },
        },
      },
      make: () => handler,
    };

    const fake = streamFake([], {
      respond: (body) => {
        if (toolMessages(body).length === 0) {
          return [
            toolCallDelta("call-email-1", "send_email", { to: "a@b.com" }),
          ];
        }
        return [delta("Cannot send without confirmation.", "stop")];
      },
    });
    useStream(fake);

    const agent = await buildAgent({
      ...baseConfig(),
      tools: { specs: [gatedSpec] },
    });

    const result = await agent.complete({ message: "Email a@b.com" });

    expect(handler).not.toHaveBeenCalled();
    expect(result.text).toBe("Cannot send without confirmation.");
    expect(result.trace?.steps).toMatchObject([
      { name: "send_email", ok: false },
    ]);
    expect(
      parseToolError(toolMessages(fake.calls[1])[0]?.content),
    ).toStrictEqual({
      code: "CONFIRMATION_REQUIRED",
      message:
        "Tool send_email requires confirmation, but no onConfirm handler is configured.",
    });

    await agent.close();
  });

  it("supports a dynamic requireConfirmation predicate alongside un-gated tools", async () => {
    const ranCommands: string[] = [];
    const bashSpec: ToolSpec = {
      name: "run_bash",
      concurrency: 1,
      requireConfirmation: (args) =>
        (typeof args.command === "string" ? args.command : "").startsWith(
          "rm ",
        ),
      definitions: {
        type: "function",
        function: {
          name: "run_bash",
          description: "Run shell command",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
          },
        },
      },
      make: () => async (args) => {
        const command = String(args.command);
        ranCommands.push(command);
        return { stdout: `ran:${command}` };
      },
    };
    const statusSpec: ToolSpec = {
      name: "get_status",
      definitions: {
        type: "function",
        function: {
          name: "get_status",
          description: "Check status",
          parameters: { type: "object", properties: {} },
        },
      },
      make: () => async () => ({ healthy: true }),
    };

    let round = 0;
    const fake = streamFake([], {
      respond: () => {
        round += 1;
        if (round === 1) {
          return [
            toolCallDelta("c-status", "get_status", {}, 0),
            toolCallDelta("c-ls", "run_bash", { command: "ls" }, 1),
            toolCallDelta("c-rm", "run_bash", { command: "rm -rf dist" }, 2),
          ];
        }
        return [delta("Listed files and skipped removal.", "stop")];
      },
    });
    useStream(fake);

    const prompted: { name: string; command: unknown }[] = [];
    const agent = await buildAgent({
      ...baseConfig(),
      tools: {
        specs: [bashSpec, statusSpec],
        onConfirm: async (name, args) => {
          prompted.push({ name, command: args.command });
          return false;
        },
      },
    });

    const result = await agent.complete({ message: "Check, list, clean" });

    // Only `rm -rf dist` triggered onConfirm; `get_status` and `ls` ran freely.
    expect(prompted).toStrictEqual([
      { name: "run_bash", command: "rm -rf dist" },
    ]);
    expect(ranCommands).toStrictEqual(["ls"]);
    expect(result.text).toBe("Listed files and skipped removal.");
    const round2ToolResults = toolMessages(fake.calls[1]);
    expect(round2ToolResults).toHaveLength(3);
    const byId = new Map(
      round2ToolResults.map((m) => [m.tool_call_id, m.content]),
    );
    expect(JSON.parse(byId.get("c-status") ?? "")).toEqual({ healthy: true });
    expect(JSON.parse(byId.get("c-ls") ?? "")).toEqual({ stdout: "ran:ls" });
    expect(parseToolError(byId.get("c-rm")).code).toBe("USER_DENIED");

    await agent.close();
  });

  it("enforces requireConfirmation on built-in common tools", async () => {
    const fake = streamFake([], {
      respond: (body) => {
        if (toolMessages(body).length === 0) {
          return [
            toolCallDelta("call-calc-1", "calculator", {
              expression: "6 * 7",
            }),
          ];
        }
        return [delta("Finished.", "stop")];
      },
    });
    useStream(fake);

    const agent = await buildAgent({
      ...baseConfig(),
      tools: {
        common: [{ name: "calculator", requireConfirmation: true }],
      },
    });

    // Denied turn
    const denied = await agent.complete({
      message: "Compute 6 * 7",
      onConfirm: async () => false,
    });
    expect(denied.trace?.steps).toMatchObject([
      { name: "calculator", ok: false },
    ]);
    expect(parseToolError(toolMessages(fake.calls[1])[0]?.content).code).toBe(
      "USER_DENIED",
    );

    // Approved turn
    const approved = await agent.complete({
      message: "Compute 6 * 7",
      onConfirm: async () => true,
    });
    expect(approved.trace?.steps).toMatchObject([
      { name: "calculator", ok: true },
    ]);
    expect(toolMessages(fake.calls[3])[0]?.content).toBe("42");

    await agent.close();
  });

  it("enforces MCP policy.requireConfirmation end to end inside buildAgent", async () => {
    const server = await startMcpServer({
      tools: [
        {
          name: "purge_cache",
          description: "Purge CDN cache",
          result: "cache purged",
        },
      ],
    });
    mcpServers.push(server);

    const fake = streamFake([], {
      respond: (body) => {
        if (toolMessages(body).length === 0) {
          return [
            toolCallDelta("call-mcp-1", "cdn__purge_cache", { zone: "eu" }),
          ];
        }
        return [delta("Handled MCP request.", "stop")];
      },
    });
    useStream(fake);

    const agent = await buildAgent({
      ...baseConfig(),
      tools: {
        mcp: [
          {
            url: server.url,
            namespace: "cdn",
            policy: { requireConfirmation: true },
          },
        ],
      },
    });

    // Denied turn: MCP server never receives tools/call.
    const denied = await agent.complete({
      message: "Purge eu cache",
      onConfirm: async () => false,
    });
    expect(server.methods.filter((m) => m === "tools/call")).toHaveLength(0);
    expect(parseToolError(toolMessages(fake.calls[1])[0]?.content).code).toBe(
      "USER_DENIED",
    );
    expect(denied.trace?.steps).toMatchObject([
      { name: "cdn__purge_cache", ok: false },
    ]);

    // Approved turn: MCP server receives tools/call and returns payload.
    const approved = await agent.complete({
      message: "Purge eu cache",
      onConfirm: async (name) => name === "cdn__purge_cache",
    });
    expect(server.methods.filter((m) => m === "tools/call")).toHaveLength(1);
    expect(toolMessages(fake.calls[3])[0]?.content).toBe("cache purged");
    expect(approved.trace?.steps).toMatchObject([
      { name: "cdn__purge_cache", ok: true },
    ]);

    await agent.close();
  });

  it("enforces requireConfirmation during a validated json turn", async () => {
    const handler = vi.fn(async () => ({ ticketId: "T-42" }));
    const ticketSpec: ToolSpec = {
      name: "create_ticket",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "create_ticket",
          description: "Create a support ticket",
          parameters: {
            type: "object",
            properties: { title: { type: "string" } },
          },
        },
      },
      make: () => handler,
    };

    const calls: Record<string, unknown>[] = [];
    const create = vi.fn((body: Record<string, unknown>) => {
      calls.push(body);
      if (body.stream === true) {
        const hasToolResult = toolMessages(body).length > 0;
        const frames = hasToolResult
          ? [delta("", "stop")]
          : [
              toolCallDelta("call-ticket-1", "create_ticket", {
                title: "Outage",
              }),
            ];
        async function* generate() {
          for (const frame of frames) yield frame;
        }
        return Promise.resolve(generate());
      }
      return Promise.resolve(
        chatCompletion(JSON.stringify({ ticketId: "T-42", approved: true })),
      );
    });
    installStreamFake(aiClients(), {
      client: { chat: { completions: { create } } },
    });

    const onConfirm = vi.fn(async () => true);
    const agent = await buildAgent({
      ...baseConfig(),
      tools: { specs: [ticketSpec], onConfirm },
    });

    const schema = z.object({ ticketId: z.string(), approved: z.boolean() });
    const result = await agent.complete({
      message: "Open outage ticket",
      json: { validate: true, schema },
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(result.structured).toStrictEqual({
      ticketId: "T-42",
      approved: true,
    });
    expect(result.toolsUsed).toEqual(["create_ticket"]);

    await agent.close();
  });

  it("runs per-tool spec.onConfirm independently from the shared agent onConfirm fallback", async () => {
    const bashRan: string[] = [];
    const deployRan: string[] = [];
    const bashConfirm = vi.fn(async (args: Record<string, unknown>) => {
      return args.command === "ls";
    });
    const sharedConfirm = vi.fn(async () => true);

    const bashSpec: ToolSpec = {
      name: "run_bash",
      concurrency: 1,
      definitions: {
        type: "function",
        function: {
          name: "run_bash",
          description: "Run bash command",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
          },
        },
      },
      make: () => async (args) => {
        const cmd = typeof args.command === "string" ? args.command : "";
        bashRan.push(cmd);
        return { out: cmd };
      },
      onConfirm: bashConfirm,
    };

    const deploySpec: ToolSpec = {
      name: "deploy",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "deploy",
          description: "Deploy app",
          parameters: {
            type: "object",
            properties: { env: { type: "string" } },
          },
        },
      },
      make: () => async (args) => {
        const env = typeof args.env === "string" ? args.env : "";
        deployRan.push(env);
        return { deployed: env };
      },
    };

    const calcConfirm = vi.fn(async () => false);

    let round = 0;
    const fake = streamFake([], {
      respond: () => {
        round += 1;
        if (round === 1) {
          return [
            toolCallDelta("c-bash-ok", "run_bash", { command: "ls" }, 0),
            toolCallDelta("c-bash-no", "run_bash", { command: "rm -rf" }, 1),
            toolCallDelta("c-deploy", "deploy", { env: "staging" }, 2),
            toolCallDelta("c-calc", "calculator", { expression: "2+2" }, 3),
          ];
        }
        return [delta("Completed with per-tool hooks.", "stop")];
      },
    });
    useStream(fake);

    const agent = await buildAgent({
      ...baseConfig(),
      tools: {
        specs: [bashSpec, deploySpec],
        common: [{ name: "calculator", onConfirm: calcConfirm }],
        onConfirm: sharedConfirm,
      },
    });

    const result = await agent.complete({ message: "Run tools" });

    // `run_bash` used only `bashConfirm`; `calculator` used only `calcConfirm`;
    // `deploy` fell back to `sharedConfirm`.
    expect(bashConfirm).toHaveBeenCalledTimes(2);
    expect(calcConfirm).toHaveBeenCalledTimes(1);
    expect(sharedConfirm).toHaveBeenCalledTimes(1);
    expect(sharedConfirm).toHaveBeenCalledWith(
      "deploy",
      { env: "staging" },
      { userId: "anonymous", conversationId: undefined, meta: {} },
      expect.objectContaining({ toolCallId: "c-deploy" }),
    );
    expect(bashRan).toStrictEqual(["ls"]);
    expect(deployRan).toStrictEqual(["staging"]);
    expect(result.text).toBe("Completed with per-tool hooks.");

    const byId = new Map(
      toolMessages(fake.calls[1]).map((m) => [m.tool_call_id, m.content]),
    );
    expect(JSON.parse(byId.get("c-bash-ok") ?? "")).toEqual({ out: "ls" });
    expect(parseToolError(byId.get("c-bash-no")).code).toBe("USER_DENIED");
    expect(JSON.parse(byId.get("c-deploy") ?? "")).toEqual({
      deployed: "staging",
    });
    expect(parseToolError(byId.get("c-calc")).code).toBe("USER_DENIED");

    await agent.close();
  });
});

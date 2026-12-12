import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletion, createFakeLlm } from "~~/test/test-utils/llm";
import { libLogger } from "~~/test/test-utils/logger";
import { parseToolError } from "~~/test/test-utils/tools";
import * as commonTools from "../../tools/common-tools-handlers/specs.js";
import * as clientMod from "../client.js";
import * as compose from "../composeMessages.js";
import * as frames from "../frames.js";
import * as prompt from "../prompt.js";
import * as tools from "../tools.js";
import * as utils from "../utils.js";

/**
 * The agent building blocks: transport wrapping, signal combination, prompt
 * composition, the frame bridge, the JSON turn and the tool set.
 *
 * Only `chat.completions.create` and the MCP connector are faked — the first is
 * the paid network boundary, the second spawns a subprocess. Everything else,
 * including `executeToolLoop`, `llmSchemaParser`, `buildToolRegistry` and
 * `resolveCommonTools`, runs for real.
 */

beforeEach(() => {
  vi.clearAllMocks();
});

describe("combineSignals", () => {
  it("returns the owned signal when the caller supplied none", async () => {
    const owned = new AbortController().signal;
    expect(utils.combineSignals(undefined, owned)).toBe(owned);
  });

  it("returns the caller signal when there is no owned one", async () => {
    const caller = new AbortController().signal;
    expect(utils.combineSignals(caller, undefined)).toBe(caller);
  });

  it("returns undefined when neither side has a signal", async () => {
    expect(utils.combineSignals(undefined, undefined)).toBeUndefined();
  });

  it("aborts the combined signal when the caller aborts", async () => {
    const caller = new AbortController();
    const owned = new AbortController();

    const combined = utils.combineSignals(caller.signal, owned.signal);
    expect(combined?.aborted).toBe(false);

    caller.abort();
    expect(combined?.aborted).toBe(true);
  });

  it("aborts the combined signal when the owned run aborts", async () => {
    const caller = new AbortController();
    const owned = new AbortController();

    const combined = utils.combineSignals(caller.signal, owned.signal);
    owned.abort();

    // The run's controller is how another replica stops this turn, so it has
    // to be able to stop it on its own.
    expect(combined?.aborted).toBe(true);
  });

  it("starts already aborted when either side is already aborted", async () => {
    const caller = new AbortController();
    caller.abort();
    const owned = new AbortController();

    const combined = utils.combineSignals(caller.signal, owned.signal);

    expect(combined?.aborted).toBe(true);
  });
});

describe("userContext", () => {
  it("returns an empty string when no user was supplied", async () => {
    expect(utils.userContext(undefined)).toBe("");
  });

  it("returns an empty string when the user carries nothing useful", async () => {
    expect(utils.userContext({})).toBe("");
    expect(utils.userContext({ other: [] })).toBe("");
  });

  it("lists every supplied field in a stable order", async () => {
    const text = utils.userContext({
      locale: "en-GB",
      timezone: "Europe/London",
      geo: "GB",
      currentDate: "2025-01-02",
    });

    expect(text).toBe(
      "\n\nInformation about the user:\n" +
        "- Locale: en-GB\n" +
        "- Timezone: Europe/London\n" +
        "- Geo: GB\n" +
        "- Current time: 2025-01-02",
    );
  });

  it("serializes the free-form extras", async () => {
    const text = utils.userContext({ other: ["beta tester", "vip"] });
    expect(text).toContain('- Other: ["beta tester","vip"]');
  });

  it("omits the heading when only empty extras were given", async () => {
    // An empty list must not produce an "Other: []" line.
    expect(utils.userContext({ other: [], locale: "" })).toBe("");
  });
});

describe("turnModel", () => {
  it("returns the base model untouched when the turn overrides nothing", async () => {
    const base = { model: "base-model", temperature: 0.4 };
    expect(utils.turnModel(base, undefined)).toBe(base);
  });

  it("folds the override over the base", async () => {
    const result = utils.turnModel(
      { model: "base", temperature: 0.1 },
      { model: "turn", temperature: 0.9 },
    );

    expect(result.model).toBe("turn");
    expect(result.temperature).toBe(0.9);
  });

  it("merges the nested tool settings instead of replacing them", async () => {
    const result = utils.turnModel(
      { model: "base", tools: { temperature: 0.1, maxRounds: 3 } },
      { model: "turn", tools: { temperature: 0.7 } },
    );

    // A per-turn temperature must not silently drop the round cap.
    expect(result.tools).toEqual({ temperature: 0.7, maxRounds: 3 });
  });

  it("merges the nested body settings and keeps the base transport", async () => {
    const request = { timeout: 1_000 };
    const result = utils.turnModel(
      { model: "base", body: { top_p: 0.5 }, request },
      { model: "turn", body: { seed: 7 } },
    );

    expect(result.body).toEqual({ top_p: 0.5, seed: 7 });
    // Transport options describe the connection, not the payload, so a turn
    // cannot change them.
    expect(result.request).toBe(request);
  });

  it("carries provider-specific body fields through the merge", async () => {
    const result = utils.turnModel(
      { model: "base", body: { thinking: { type: "enabled" } } },
      { model: "turn", body: { top_p: 0.5 } },
    );

    expect(result.body).toEqual({
      thinking: { type: "enabled" },
      top_p: 0.5,
    });
  });
});

describe("withRequestOptions", () => {
  /** A minimal client whose `create` records the options it was handed. */
  function fakeClient() {
    const create = vi.fn((body: unknown, options?: unknown) =>
      Promise.resolve({ body, options }),
    );
    const model = { name: "some-model" };
    const client = {
      chat: { completions: { create }, models: model },
    };
    return { client, create, model };
  }

  it("returns the same client when no defaults were configured", async () => {
    const { client } = fakeClient();
    expect(clientMod.withRequestOptions(client as never, undefined)).toBe(
      client,
    );
  });

  it("injects the configured transport defaults into every create call", async () => {
    const { client, create } = fakeClient();
    const wrapped = clientMod.withRequestOptions(client as never, {
      timeout: 5_000,
    });

    await wrapped.chat.completions.create({ messages: [] } as never, {
      maxRetries: 2,
    });

    // Caller options win over the defaults.
    expect(create).toHaveBeenCalledWith(
      { messages: [] },
      {
        timeout: 5_000,
        maxRetries: 2,
      },
    );
  });

  it("leaves other completion members reachable", async () => {
    const marker = { marker: true };
    const client = {
      chat: { completions: { create: vi.fn(), models: marker } },
    };
    const wrapped = clientMod.withRequestOptions(client as never, {
      timeout: 1,
    });

    // The wrapper proxies `completions` too, so an untouched member still
    // resolves through to the SDK object rather than reading as missing.
    expect(
      (wrapped.chat.completions as unknown as { models: unknown }).models,
    ).toBe(marker);
  });

  it("forwards non-completions members of chat", async () => {
    const marker = { marker: true };
    const client = {
      chat: { completions: { create: vi.fn() }, completionsMarker: marker },
    };
    const wrapped = clientMod.withRequestOptions(client as never, {
      timeout: 1,
    });

    expect(
      (wrapped.chat as unknown as { completionsMarker: unknown })
        .completionsMarker,
    ).toBe(marker);
  });
});

describe("composeMessages", () => {
  it("puts the system prompt first, history in the middle and the ask last", async () => {
    const messages = compose.composeMessages({
      systemInstructions: "Be concise.",
      userContext: "",
      history: [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "answer" },
      ],
      message: "now",
    });

    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(messages[0]).toEqual({ role: "system", content: "Be concise." });
    expect(messages[3]).toEqual({ role: "user", content: "now" });
  });

  it("appends the user context to the system prompt", async () => {
    const messages = compose.composeMessages({
      systemInstructions: "Be concise.",
      userContext: "\n\nInformation about the user:\n- Locale: en-GB",
      history: [],
      message: "hi",
    });

    expect(messages[0]?.content).toBe(
      "Be concise.\n\nInformation about the user:\n- Locale: en-GB",
    );
  });

  it("does not mutate the history it was given", async () => {
    const history = [{ role: "user" as const, content: "earlier" }];
    compose.composeMessages({
      systemInstructions: "s",
      userContext: "",
      history,
      message: "now",
    });

    expect(history).toEqual([{ role: "user", content: "earlier" }]);
  });

  it("merges a leading summary system message into the first system message", async () => {
    const messages = compose.composeMessages({
      systemInstructions: "Be concise.",
      userContext: "\n\nInformation about the user:\n- Locale: en-GB",
      history: [
        {
          role: "system",
          content: "[System Note: Earlier conversation summary: prior facts]",
        },
        { role: "user", content: "recent" },
      ],
      message: "now",
    });

    expect(messages).toEqual([
      {
        role: "system",
        content:
          "Be concise.\n\nInformation about the user:\n- Locale: en-GB\n\n[System Note: Earlier conversation summary: prior facts]",
      },
      { role: "user", content: "recent" },
      { role: "user", content: "now" },
    ]);
  });

  it("keeps the summary as the sole system message when no system prompt is set", async () => {
    const messages = compose.composeMessages({
      systemInstructions: "",
      userContext: "",
      history: [
        {
          role: "system",
          content: "[System Note: Earlier conversation summary: prior facts]",
        },
        { role: "user", content: "recent" },
      ],
      message: "now",
    });

    expect(messages).toEqual([
      {
        role: "system",
        content: "[System Note: Earlier conversation summary: prior facts]",
      },
      { role: "user", content: "recent" },
      { role: "user", content: "now" },
    ]);
  });
});

describe("FrameQueue", () => {
  it("buffers frames pushed before anything is pulled", async () => {
    const queue = new frames.FrameQueue();
    queue.push({ type: "chunk", text: "a" });
    queue.push({ type: "chunk", text: "b" });
    queue.close();

    const seen: unknown[] = [];
    for await (const frame of queue.frames()) seen.push(frame);

    expect(seen).toEqual([
      { type: "chunk", text: "a" },
      { type: "chunk", text: "b" },
    ]);
  });

  it("hands a live frame straight to a waiting reader", async () => {
    const queue = new frames.FrameQueue();
    const iterator = queue.frames()[Symbol.asyncIterator]();

    const pending = iterator.next();
    queue.push({ type: "chunk", text: "live" });

    await expect(pending).resolves.toEqual({
      value: { type: "chunk", text: "live" },
      done: false,
    });
  });

  it("resolves a waiting reader when the queue closes", async () => {
    const queue = new frames.FrameQueue();
    const iterator = queue.frames()[Symbol.asyncIterator]();

    const pending = iterator.next();
    queue.close();

    await expect(pending).resolves.toEqual({ value: undefined, done: true });
  });

  it("ignores a push after close instead of throwing", async () => {
    const queue = new frames.FrameQueue();
    queue.close();

    expect(() => {
      queue.push({ type: "chunk", text: "late" });
    }).not.toThrow();
  });

  it("closes idempotently", async () => {
    const queue = new frames.FrameQueue();
    queue.close();
    expect(() => {
      queue.close();
    }).not.toThrow();
  });

  it("closes when the consumer returns early", async () => {
    const queue = new frames.FrameQueue();
    queue.push({ type: "chunk", text: "a" });
    const iterator = queue.frames()[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.return?.(undefined);

    // After an early return the queue must be closed, so a later push is a
    // no-op rather than an unbounded leak.
    queue.push({ type: "chunk", text: "b" });
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
  });

  it("drains a completed queue then reports done", async () => {
    const queue = new frames.FrameQueue();
    queue.push({ type: "chunk", text: "a" });
    queue.close();
    const iterator = queue.frames()[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
  });
});

describe("framesOf", () => {
  it("replays a fixed list in order", async () => {
    const seen: unknown[] = [];
    for await (const frame of frames.framesOf([
      { type: "init", conversationId: 1 },
      { type: "done" },
    ])) {
      seen.push(frame);
    }

    expect(seen).toEqual([
      { type: "init", conversationId: 1 },
      { type: "done" },
    ]);
  });

  it("reports done immediately for an empty list", async () => {
    const iterator = frames.framesOf([])[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
  });
});

describe("resolveCommonTools", () => {
  it("returns nothing for an empty selection", async () => {
    expect(commonTools.resolveCommonTools()).toEqual([]);
    expect(commonTools.resolveCommonTools([])).toEqual([]);
  });

  it("resolves a bare name with the package defaults", async () => {
    const [spec] = commonTools.resolveCommonTools(["calculator"]);

    expect(spec.name).toBe("calculator");
    const handler = spec.make({ userId: "u-1", log: libLogger } as never);
    expect(await handler({ expression: "2 + 3 * 4" }, {} as never)).toBe("14");
    expect(spec.definitions).toMatchObject({
      type: "function",
      function: { name: "calculator" },
    });
  });

  it("orders the specs by the declared defaults, not by the request", async () => {
    const specs = commonTools.resolveCommonTools([
      "calculator",
      "get_document",
    ]);

    // `get_document` is declared first, so it must come first regardless of
    // the order the host listed them in.
    expect(specs.map((spec) => spec.name)).toEqual([
      "get_document",
      "calculator",
    ]);
  });

  it("dedupes a repeated name, keeping the last entry", async () => {
    const specs = commonTools.resolveCommonTools([
      "calculator",
      { name: "calculator", maxCalls: 2 },
    ]);

    expect(specs).toHaveLength(1);
    expect(specs[0]?.maxCalls).toBe(2);
  });

  it("keeps the built-in cache policy when the entry does not override it", async () => {
    const [spec] = commonTools.resolveCommonTools(["get_document"]);

    expect(spec.cache).toEqual({ ttl: 3600, scoped: true });
    expect(spec.stream).toEqual({ emitResult: "none" });
  });

  it("resolves list_documents uncached by default with emitResult none", async () => {
    const [spec] = commonTools.resolveCommonTools(["list_documents"]);

    expect(spec.name).toBe("list_documents");
    expect(spec.cache).toBeUndefined();
    expect(spec.stream).toEqual({ emitResult: "none" });
    expect(spec.definitions).toMatchObject({
      type: "function",
      function: { name: "list_documents" },
    });
  });

  it("merges a partial cache override onto the defaults", async () => {
    const [spec] = commonTools.resolveCommonTools([
      { name: "get_document", cache: { ttl: 10 } },
    ]);

    // A partial override must not drop `scoped`, which is the safety property.
    expect(spec.cache).toEqual({ ttl: 10, scoped: true });
  });

  it("accepts a full cache override when the tool has no default", async () => {
    const [spec] = commonTools.resolveCommonTools([
      { name: "calculator", cache: { ttl: 60 } },
    ]);

    expect(spec.cache).toEqual({ ttl: 60 });
  });

  it("overrides the call cap and the concurrency", async () => {
    const [spec] = commonTools.resolveCommonTools([
      { name: "extractor", maxCalls: 1, concurrency: 5 },
    ]);

    expect(spec.maxCalls).toBe(1);
    expect(spec.concurrency).toBe(5);
  });

  it("omits an unset cap so the registry applies its own default", async () => {
    const [spec] = commonTools.resolveCommonTools(["calculator"]);

    expect(spec).not.toHaveProperty("maxCalls");
    expect(spec).not.toHaveProperty("concurrency");
    expect(spec).not.toHaveProperty("requireConfirmation");
    expect(spec).not.toHaveProperty("onConfirm");
  });

  it("forwards requireConfirmation and per-tool onConfirm on common tools", async () => {
    const predicate = (args: Record<string, unknown>) =>
      (typeof args.expression === "string" ? args.expression : "").includes(
        "*",
      );
    const onConfirm = vi.fn(async () => true);

    const [boolSpec] = commonTools.resolveCommonTools([
      { name: "calculator", requireConfirmation: true },
    ]);
    const [fnSpec] = commonTools.resolveCommonTools([
      { name: "calculator", requireConfirmation: predicate, onConfirm },
    ]);

    expect(boolSpec.requireConfirmation).toBe(true);
    expect(boolSpec).not.toHaveProperty("onConfirm");
    expect(fnSpec.requireConfirmation).toBe(predicate);
    expect(fnSpec.onConfirm).toBe(onConfirm);
  });

  it("lets the host supply its own handler", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const [spec] = commonTools.resolveCommonTools([
      { name: "calculator", make: () => handler },
    ]);

    // `make` is a factory: calling it must return the handler, not invoke it.
    const made = spec.make({ userId: "u", conversationId: 1 });
    expect(made).toBe(handler);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("assembleTools", () => {
  function spec(name: string) {
    return {
      name,
      make: () => vi.fn(async () => ({ ok: true })),
      definitions: {
        type: "function" as const,
        function: { name, description: "", parameters: {} },
      },
    };
  }

  it("returns no tools when nothing was configured", async () => {
    await expect(tools.assembleTools(undefined)).resolves.toEqual({
      specs: [],
      definitions: [],
      mcp: undefined,
    });
  });

  it("combines the built-ins with the host specs", async () => {
    const assembled = await tools.assembleTools({
      common: ["calculator"],
      specs: [spec("mine")],
    });

    expect(assembled.specs.map((entry) => entry.name)).toEqual([
      "calculator",
      "mine",
    ]);
    expect(assembled.definitions).toHaveLength(2);
    expect(assembled.mcp).toBeUndefined();
  });

  it("rejects two host specs claiming one name", async () => {
    await expect(
      tools.assembleTools({ specs: [spec("dup"), spec("dup")] }),
    ).rejects.toThrow('Duplicate tool name "dup" in AgentConfig.');
  });

  it("rejects a host spec that shadows a built-in", async () => {
    await expect(
      tools.assembleTools({
        common: ["calculator"],
        specs: [spec("calculator")],
      }),
    ).rejects.toThrow('Duplicate tool name "calculator" in AgentConfig.');
  });
});

describe("bindTools", () => {
  it("binds the specs to the caller's identity", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const registry = tools.bindTools(
      [
        {
          name: "mine",
          make: () => handler,
          definitions: {
            type: "function",
            function: { name: "mine", description: "", parameters: {} },
          },
        },
      ],
      { userId: "u-1" },
    );

    const result = await registry.handlers.mine(
      {},
      { toolCallId: "c", callIndex: 1, callTotal: 1 },
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true });
    // `trackTool` is what records the call for the trace.
    expect(registry.usedTools.has("mine")).toBe(true);
    expect(registry.definitions.mine).toMatchObject({
      function: { name: "mine" },
    });
  });

  it("forwards options.onConfirm to buildToolRegistry and fails closed when omitted", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const gatedSpec = {
      name: "dangerous",
      requireConfirmation: true as const,
      make: () => handler,
      definitions: {
        type: "function" as const,
        function: { name: "dangerous", description: "", parameters: {} },
      },
    };
    const execCtx = { toolCallId: "c", callIndex: 1, callTotal: 1 };

    const withoutConfirm = tools.bindTools([gatedSpec], { userId: "u-1" });
    expect(
      parseToolError(await withoutConfirm.handlers.dangerous({}, execCtx)).code,
    ).toBe("CONFIRMATION_REQUIRED");
    expect(handler).not.toHaveBeenCalled();

    const onConfirm = vi.fn(async () => true);
    const withConfirm = tools.bindTools(
      [gatedSpec],
      { userId: "u-1" },
      { onConfirm },
    );
    expect(await withConfirm.handlers.dangerous({ x: 1 }, execCtx)).toEqual({
      ok: true,
    });
    expect(onConfirm).toHaveBeenCalledWith(
      "dangerous",
      { x: 1 },
      { userId: "u-1" },
      execCtx,
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("buildHistoryMessages", () => {
  it("converts history without calling the model when compaction is off", async () => {
    const llm = createFakeLlm(chatCompletion("unused"));

    const messages = await prompt.buildHistoryMessages({
      history: [{ id: 1, role: "user", message: "hi" }],
      state: { summary: null, throughMessageId: null },
      compaction: undefined,
      conversationId: undefined,
      client: llm.client as never,
      model: { model: "test-model" },
    });

    expect(messages).toEqual([{ role: "user", content: "hi" }]);
    expect(llm.calls).toHaveLength(0);
  });
});

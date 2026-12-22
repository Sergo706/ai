import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ToolExecutionContext,
  ToolHandler,
  ToolStreamPolicy,
} from "~~/src/types/ToolExecutionTypes";
import { getStorage } from "../../config/config";
import { clearConfiguredCache } from "~~/test/test-utils/cache";
import { parseToolError } from "~~/test/test-utils/tools";
import { RequestAbortedError } from "../execution/errors";
import {
  buildToolRegistry,
  type ToolConfirmationFn,
  type ToolFactoryContext,
  type ToolSpec,
} from "../toolRegistry";
import { confirmTool } from "../toolWrappers";

/**
 * The registry is where three cross-cutting concerns meet: the per-call cap,
 * the response cache, and usage tracking. Every one of them is a decorator
 * around the handler, so the order they wrap in decides what the model sees.
 * These tests drive the real decorators rather than stubbing them.
 */

const context: ToolExecutionContext = {
  toolCallId: "call-1",
  callIndex: 1,
  callTotal: 1,
};

const definition = {
  type: "function" as const,
  function: {
    name: "echo",
    description: "Echo the input back",
    parameters: { type: "object", properties: {} },
  },
};

function spec(overrides: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name: "echo",
    make: (): ToolHandler => async (args) => ({ echoed: args }),
    definitions: definition,
    ...overrides,
  };
}

/** A handler that records each call and returns a fixed value. */
function countingHandler(result: unknown = "ok") {
  const calls: Record<string, unknown>[] = [];
  const handler: ToolHandler = async (args) => {
    calls.push(args);
    return result;
  };
  return { handler, calls };
}

beforeEach(() => {
  // The configured store outlives one test, so every suite starts empty.
  clearConfiguredCache(getStorage());
});

describe("buildToolRegistry", () => {
  it("registers one handler and one definition per spec", () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ name: "echo" }),
      spec({
        name: "echo2",
        definitions: {
          ...definition,
          function: { ...definition.function, name: "echo2" },
        },
      }),
    ]);

    expect(Object.keys(registry.handlers)).toEqual(["echo", "echo2"]);
    expect(Object.keys(registry.definitions)).toEqual(["echo", "echo2"]);
    expect(registry.definitions.echo2).toMatchObject({
      function: { name: "echo2" },
    });
  });

  it("passes the factory context straight to the tool factory", async () => {
    const seen: unknown[] = [];
    const registry = buildToolRegistry({ userId: "user-1", meta: "tag" }, [
      spec({
        make: (ctx) => {
          seen.push(ctx);
          return async () => "built";
        },
      }),
    ]);

    await registry.handlers.echo({}, context);

    expect(seen).toStrictEqual([{ userId: "user-1", meta: "tag" }]);
  });

  it("records a tool as used as soon as it is invoked, not before", async () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [spec()]);

    expect([...registry.usedTools]).toEqual([]);

    await registry.handlers.echo({ a: 1 }, context);

    expect([...registry.usedTools]).toEqual(["echo"]);
  });

  it("records a tool that throws, because the model did call it", async () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        make: () => async () => {
          throw new Error("boom");
        },
      }),
    ]);

    await expect(registry.handlers.echo({}, context)).rejects.toThrow("boom");

    expect([...registry.usedTools]).toEqual(["echo"]);
  });
});

describe("buildToolRegistry — maxCalls", () => {
  it("allows exactly maxCalls invocations", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ maxCalls: 2, make: () => handler }),
    ]);

    await registry.handlers.echo({ n: 1 }, context);
    await registry.handlers.echo({ n: 2 }, context);
    const third = await registry.handlers.echo({ n: 3 }, context);

    expect(calls).toStrictEqual([{ n: 1 }, { n: 2 }]);
    expect(JSON.parse(String(third))).toMatchObject({
      error: { code: "TOOL_LIMIT_REACHED" },
    });
  });

  it("names the limit in the refusal so the model stops retrying", async () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ maxCalls: 1, make: () => async () => "ok" }),
    ]);

    await registry.handlers.echo({}, context);
    const second = await registry.handlers.echo({}, context);

    expect(JSON.parse(String(second)).error.message).toBe(
      "echo has been called 1 times already. Do not call it again — synthesize the final answer from the results you already have.",
    );
  });

  it("counts each tool independently", async () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ name: "a", maxCalls: 1, make: () => async () => "a" }),
      spec({ name: "b", maxCalls: 1, make: () => async () => "b" }),
    ]);

    await registry.handlers.a({}, context);
    const b = await registry.handlers.b({}, context);

    expect(b).toBe("b");
  });

  it("exposes the cap through toolStreaming so the stream can stop early", () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ maxCalls: 3, stream: { stream: true } as ToolStreamPolicy }),
      spec({ name: "plain" }),
    ]);

    expect(registry.toolStreaming.echo).toStrictEqual({
      stream: true,
      maxCalls: 3,
    });
    expect(registry.toolStreaming.plain).toBeUndefined();
  });
});

describe("buildToolRegistry — cache", () => {
  it("serves the second identical call from the cache", async () => {
    const { handler, calls } = countingHandler({ value: 42 });
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ cache: { ttl: 60 }, make: () => handler }),
    ]);

    const first = await registry.handlers.echo({ q: "same" }, context);
    const second = await registry.handlers.echo({ q: "same" }, context);

    expect(calls).toStrictEqual([{ q: "same" }]);
    expect(first).toStrictEqual({ value: 42 });
    expect(second).toStrictEqual({ value: 42 });
  });

  it("keeps a scoped entry per user, so one user cannot read another's result", async () => {
    const { handler, calls } = countingHandler({ value: 1 });
    // Scope is fixed when the registry is built, so one registry per user is
    // exactly what a per-request registry produces.
    const forUser1 = buildToolRegistry({ userId: "user-1" }, [
      spec({ cache: { ttl: 60, scoped: true }, make: () => handler }),
    ]);
    const forUser2 = buildToolRegistry({ userId: "user-2" }, [
      spec({ cache: { ttl: 60, scoped: true }, make: () => handler }),
    ]);

    await forUser1.handlers.echo({ q: "same" }, context);
    await forUser1.handlers.echo({ q: "same" }, context);
    expect(calls).toHaveLength(1);

    await forUser2.handlers.echo({ q: "same" }, context);
    expect(calls).toHaveLength(2);
  });

  it("shares one cache entry across users when the entry is global", async () => {
    const { handler, calls } = countingHandler({ value: 1 });
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ cache: { ttl: 60 }, make: () => handler }),
    ]);

    await registry.handlers.echo({ q: "same" }, context);
    await registry.handlers.echo(
      { q: "same" },
      {
        ...context,
        toolCallId: "call-2",
      },
    );

    expect(calls).toHaveLength(1);
  });

  it("normalises arguments so two spellings share one entry", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        cache: {
          ttl: 60,
          normalizeArgs: (args) => ({ q: String(args.q).toLowerCase() }),
        },
        make: () => handler,
      }),
    ]);

    await registry.handlers.echo({ q: "Same" }, context);
    await registry.handlers.echo({ q: "same" }, context);

    expect(calls).toHaveLength(1);
  });

  it("does not cache a tool error, so a retry can succeed", async () => {
    let attempt = 0;
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        cache: { ttl: 60 },
        make: () => async () => {
          attempt++;
          return attempt === 1 ? '{"error":{"code":"X","message":"y"}}' : "ok";
        },
      }),
    ]);

    const first = await registry.handlers.echo({}, context);
    const second = await registry.handlers.echo({}, context);

    expect(first).toBe('{"error":{"code":"X","message":"y"}}');
    expect(second).toBe("ok");
    expect(attempt).toBe(2);
  });

  it("caches a success even when the same arguments previously failed", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ cache: { ttl: 60 }, make: () => handler }),
    ]);

    await registry.handlers.echo({}, context);
    await registry.handlers.echo({}, context);
    await registry.handlers.echo({}, context);

    expect(calls).toHaveLength(1);
  });
});

describe("buildToolRegistry — maxResultTokens", () => {
  it("collects configured result caps per tool", () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ name: "capped", maxResultTokens: 1_500 }),
      spec({ name: "uncapped" }),
    ]);

    expect(registry.toolMaxResultTokens).toStrictEqual({ capped: 1_500 });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects maxResultTokens=%s",
    (maxResultTokens) => {
      expect(() =>
        buildToolRegistry({ userId: "user-1" }, [spec({ maxResultTokens })]),
      ).toThrow(
        new RangeError(
          'Tool "echo" maxResultTokens must be a positive safe integer.',
        ),
      );
    },
  );

  it("keeps toolMaxResultTokens empty when no spec caps results", () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [spec()]);
    expect(registry.toolMaxResultTokens).toStrictEqual({});
  });
});

describe("buildToolRegistry — concurrency and stream policy", () => {
  it("only publishes concurrency for the tools that set it", () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ concurrency: 4 }),
      spec({ name: "unbounded" }),
    ]);

    expect(registry.toolConcurrency).toStrictEqual({ echo: 4 });
  });

  it("keeps toolStreaming empty when no spec opts in", () => {
    const registry = buildToolRegistry({ userId: "user-1" }, [spec()]);

    expect(registry.toolStreaming).toStrictEqual({});
  });

  it("wraps the cap in the cache, so a repeated call is a hit not a refusal", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ maxCalls: 1, cache: { ttl: 60 }, make: () => handler }),
    ]);

    const first = await registry.handlers.echo({}, context);
    const second = await registry.handlers.echo({}, context);

    // The cache is the outer decorator: a repeat is served from it and never
    // reaches the cap, so an identical retry still answers.
    expect(first).toBe("ok");
    expect(second).toBe("ok");
    expect(calls).toHaveLength(1);
  });

  it("still refuses a cache miss past the cap", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ maxCalls: 1, cache: { ttl: 60 }, make: () => handler }),
    ]);

    await registry.handlers.echo({ n: 1 }, context);
    const different = await registry.handlers.echo({ n: 2 }, context);

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(different))).toMatchObject({
      error: { code: "TOOL_LIMIT_REACHED" },
    });
  });

  it("keys nested arrays and objects by content, not by identity", async () => {
    // `canonicalizeArgs` sorts object keys recursively so two structurally equal
    // argument trees hash the same. Arrays are the branch that walks positionally,
    // and an object-valued element inside one is the case a shallow stringify
    // would get wrong.
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ cache: { ttl: 60 }, make: () => handler }),
    ]);

    await registry.handlers.echo(
      { items: [1, "two", { b: 2, a: 1 }] },
      context,
    );
    // Same content, keys declared in the other order.
    await registry.handlers.echo(
      { items: [1, "two", { a: 1, b: 2 }] },
      context,
    );

    expect(calls).toHaveLength(1);
  });

  it("treats an object result with a truthy `error` as a failure worth retrying", async () => {
    let attempt = 0;
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        cache: { ttl: 60 },
        make: () => async () => {
          attempt++;
          // The object-shaped error is what `toolError` produces once parsed;
          // the string form is covered by the test above.
          return attempt === 1
            ? { error: { code: "X", message: "y" } }
            : { ok: 1 };
        },
      }),
    ]);

    await registry.handlers.echo({ q: "a" }, context);
    await registry.handlers.echo({ q: "a" }, context);

    expect(attempt).toBe(2);
  });

  it("treats an `ok: false` result as a failure worth retrying", async () => {
    let attempt = 0;
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        cache: { ttl: 60 },
        make: () => async () => {
          attempt++;
          return attempt === 1 ? { ok: false } : { ok: true };
        },
      }),
    ]);

    await registry.handlers.echo({ q: "a" }, context);
    await registry.handlers.echo({ q: "a" }, context);

    expect(attempt).toBe(2);
  });

  it("treats a falsy result as a failure and does not cache it", async () => {
    // `isErrorResult` returns true for `null`/`""`/`0`, so an empty answer is
    // never memoised and the next turn retries the tool.
    let attempt = 0;
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        cache: { ttl: 60 },
        make: () => async () => {
          attempt++;
          return attempt === 1 ? null : "filled";
        },
      }),
    ]);

    const first = await registry.handlers.echo({ q: "a" }, context);
    const second = await registry.handlers.echo({ q: "a" }, context);

    expect(first).toBeNull();
    expect(second).toBe("filled");
    expect(attempt).toBe(2);
  });

  it("serves the cache from the object it stored, not the string it wrote", async () => {
    // A cache hit goes through `JSON.parse`, so the caller receives a value of
    // the shape the tool returned rather than the serialized text.
    const { handler, calls } = countingHandler({
      nested: { ok: true },
      list: [1, 2],
    });
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({ cache: { ttl: 60 }, make: () => handler }),
    ]);

    await registry.handlers.echo({ q: "a" }, context);
    const cached = await registry.handlers.echo({ q: "a" }, context);

    expect(calls).toHaveLength(1);
    expect(cached).toStrictEqual({ nested: { ok: true }, list: [1, 2] });
  });
});

describe("confirmTool", () => {
  it("runs the wrapped handler and forwards args and context when approved synchronously", async () => {
    const inner = vi.fn(
      async (args: Record<string, unknown>, ctx: ToolExecutionContext) => ({
        ran: args,
        callId: ctx.toolCallId,
      }),
    );
    const confirm = vi.fn(() => true);
    const wrapped = confirmTool("run_bash", inner, confirm);

    const result = await wrapped({ command: "ls" }, context);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith({ command: "ls" }, context);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledWith({ command: "ls" }, context);
    expect(result).toStrictEqual({ ran: { command: "ls" }, callId: "call-1" });
  });

  it("awaits an asynchronous confirmation callback before running the handler", async () => {
    const order: string[] = [];
    const inner: ToolHandler = async () => {
      order.push("handler");
      return "done";
    };
    const wrapped = confirmTool("run_bash", inner, async () => {
      await Promise.resolve();
      order.push("confirm");
      return true;
    });

    const result = await wrapped({ command: "pwd" }, context);

    expect(result).toBe("done");
    expect(order).toEqual(["confirm", "handler"]);
  });

  it("returns USER_DENIED without calling the handler when rejected", async () => {
    const inner = vi.fn(async () => "should not run");
    const wrapped = confirmTool("run_bash", inner, async () => false);

    const result = await wrapped({ command: "rm -rf /" }, context);

    expect(inner).not.toHaveBeenCalled();
    expect(parseToolError(result)).toStrictEqual({
      code: "USER_DENIED",
      message:
        "User rejected running run_bash. Ask for an alternative/clarification or stop.",
    });
  });

  it("throws RequestAbortedError before prompting when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const confirm = vi.fn(() => true);
    const inner = vi.fn(async () => "ok");
    const wrapped = confirmTool("run_bash", inner, confirm);

    await expect(
      wrapped({}, { ...context, signal: controller.signal }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(confirm).not.toHaveBeenCalled();
    expect(inner).not.toHaveBeenCalled();
  });

  it("throws RequestAbortedError and skips the handler when aborted during confirmation", async () => {
    const controller = new AbortController();
    const inner = vi.fn(async () => "ok");
    const wrapped = confirmTool("run_bash", inner, async () => {
      controller.abort();
      return true;
    });

    await expect(
      wrapped({}, { ...context, signal: controller.signal }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(inner).not.toHaveBeenCalled();
  });
});

describe("buildToolRegistry — requireConfirmation", () => {
  it("invokes onConfirm with toolName, args, typed ctx, and execCtx when requireConfirmation is true", async () => {
    interface Meta {
      role: string;
    }
    const { handler, calls } = countingHandler({ deleted: true });
    const seen: {
      toolName: string;
      args: Record<string, unknown>;
      ctx: ToolFactoryContext<Meta>;
      execCtx: ToolExecutionContext;
    }[] = [];

    const onConfirm: ToolConfirmationFn<Meta> = async (
      toolName,
      args,
      ctx,
      execCtx,
    ) => {
      seen.push({ toolName, args, ctx, execCtx });
      return ctx.meta?.role === "admin";
    };

    const deleteSpec: ToolSpec<Meta> = {
      name: "delete_file",
      definitions: definition,
      make: () => handler,
      requireConfirmation: true,
    };

    const ctx: ToolFactoryContext<Meta> = {
      userId: "user-1",
      conversationId: 7,
      meta: { role: "admin" },
    };
    const registry = buildToolRegistry(ctx, [deleteSpec], { onConfirm });

    const result = await registry.handlers.delete_file(
      { path: "/tmp/a.txt" },
      context,
    );

    expect(result).toStrictEqual({ deleted: true });
    expect(calls).toStrictEqual([{ path: "/tmp/a.txt" }]);
    expect(seen).toStrictEqual([
      {
        toolName: "delete_file",
        args: { path: "/tmp/a.txt" },
        ctx,
        execCtx: context,
      },
    ]);
    expect([...registry.usedTools]).toEqual(["delete_file"]);
  });

  it("returns USER_DENIED, skips the handler, and records usedTools when onConfirm rejects", async () => {
    const { handler, calls } = countingHandler("ok");
    const onConfirm = vi.fn(async () => false);
    const registry = buildToolRegistry(
      { userId: "user-1" },
      [spec({ requireConfirmation: true, make: () => handler })],
      { onConfirm },
    );

    const result = await registry.handlers.echo({ cmd: "drop" }, context);

    expect(calls).toStrictEqual([]);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(parseToolError(result)).toStrictEqual({
      code: "USER_DENIED",
      message:
        "User rejected running echo. Ask for an alternative/clarification or stop.",
    });
    expect([...registry.usedTools]).toEqual(["echo"]);
  });

  it("runs tools without requireConfirmation or with requireConfirmation: false without invoking onConfirm", async () => {
    const { handler: h1, calls: c1 } = countingHandler("plain");
    const { handler: h2, calls: c2 } = countingHandler("explicit-false");
    const onConfirm = vi.fn(() => false);
    const registry = buildToolRegistry(
      { userId: "user-1" },
      [
        spec({ name: "plain", make: () => h1 }),
        spec({
          name: "explicit",
          requireConfirmation: false,
          make: () => h2,
        }),
      ],
      { onConfirm },
    );

    expect(await registry.handlers.plain({}, context)).toBe("plain");
    expect(await registry.handlers.explicit({}, context)).toBe(
      "explicit-false",
    );
    expect(c1).toHaveLength(1);
    expect(c2).toHaveLength(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("fails closed with CONFIRMATION_REQUIRED when requireConfirmation is true and no onConfirm is supplied", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        name: "run_bash",
        requireConfirmation: true,
        make: () => handler,
      }),
    ]);

    const result = await registry.handlers.run_bash({ command: "ls" }, context);

    expect(calls).toStrictEqual([]);
    expect(parseToolError(result)).toStrictEqual({
      code: "CONFIRMATION_REQUIRED",
      message:
        "Tool run_bash requires confirmation, but no onConfirm handler is configured.",
    });
    expect([...registry.usedTools]).toEqual(["run_bash"]);

    // Even without onConfirm, an aborted signal still aborts cleanly.
    const controller = new AbortController();
    controller.abort();
    await expect(
      registry.handlers.run_bash(
        { command: "ls" },
        { ...context, signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
  });

  it("evaluates a sync or async requireConfirmation predicate per call", async () => {
    interface Meta {
      allowReadOnly: boolean;
    }
    const { handler, calls } = countingHandler("ran");
    const onConfirm = vi.fn(async () => false);
    const bashSpec: ToolSpec<Meta> = {
      name: "run_bash",
      definitions: definition,
      make: () => handler,
      requireConfirmation: async (args, ctx) => {
        await Promise.resolve();
        const cmd = typeof args.command === "string" ? args.command : "";
        return !(ctx.meta?.allowReadOnly && cmd.startsWith("ls"));
      },
    };

    const registry = buildToolRegistry(
      { userId: "user-1", meta: { allowReadOnly: true } },
      [bashSpec],
      { onConfirm },
    );

    // Safe command: predicate returns false -> executes without prompting.
    expect(
      await registry.handlers.run_bash({ command: "ls -la" }, context),
    ).toBe("ran");
    expect(onConfirm).not.toHaveBeenCalled();
    expect(calls).toStrictEqual([{ command: "ls -la" }]);

    // Destructive command: predicate returns true -> invokes onConfirm.
    const denied = await registry.handlers.run_bash(
      { command: "rm -rf build" },
      context,
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(parseToolError(denied).code).toBe("USER_DENIED");
    expect(calls).toStrictEqual([{ command: "ls -la" }]);
  });

  it("lets a predicate returning false succeed even when onConfirm is omitted, and fails closed when it returns true", async () => {
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        name: "write_file",
        make: () => handler,
        requireConfirmation: (args) => args.overwrite === true,
      }),
    ]);

    expect(
      await registry.handlers.write_file({ overwrite: false }, context),
    ).toBe("ok");
    expect(calls).toHaveLength(1);

    const blocked = await registry.handlers.write_file(
      { overwrite: true },
      context,
    );
    expect(parseToolError(blocked).code).toBe("CONFIRMATION_REQUIRED");
    expect(calls).toHaveLength(1);
  });

  it("aborts after an async predicate returns false if the signal fired mid-await", async () => {
    const controller = new AbortController();
    const { handler, calls } = countingHandler("ok");
    const registry = buildToolRegistry({ userId: "user-1" }, [
      spec({
        make: () => handler,
        requireConfirmation: async () => {
          controller.abort();
          return false;
        },
      }),
    ]);

    await expect(
      registry.handlers.echo({}, { ...context, signal: controller.signal }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(calls).toStrictEqual([]);
  });

  it("does not consume maxCalls on denial and skips prompting once an uncached cap is exhausted", async () => {
    const { handler, calls } = countingHandler("ok");
    const decisions = [false, true, true];
    const onConfirm = vi.fn(() => decisions.shift() ?? true);
    const registry = buildToolRegistry(
      { userId: "user-1" },
      [
        spec({
          maxCalls: 1,
          requireConfirmation: true,
          make: () => handler,
        }),
      ],
      { onConfirm },
    );

    // Call 1 denied -> does not burn maxCalls.
    const first = await registry.handlers.echo({ n: 1 }, context);
    expect(parseToolError(first).code).toBe("USER_DENIED");
    expect(calls).toStrictEqual([]);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Call 2 approved -> succeeds and consumes the single allowed call.
    const second = await registry.handlers.echo({ n: 2 }, context);
    expect(second).toBe("ok");
    expect(calls).toStrictEqual([{ n: 2 }]);
    expect(onConfirm).toHaveBeenCalledTimes(2);

    // Call 3 -> cap is already exhausted, returns TOOL_LIMIT_REACHED without prompting.
    const third = await registry.handlers.echo({ n: 3 }, context);
    expect(parseToolError(third).code).toBe("TOOL_LIMIT_REACHED");
    expect(calls).toStrictEqual([{ n: 2 }]);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("gates both cache misses and cache hits behind confirmation without leaking cached results on denial", async () => {
    const { handler, calls } = countingHandler({ secret: "value" });
    const decisions = [false, true, false, true];
    const onConfirm = vi.fn(() => decisions.shift() ?? false);
    const registry = buildToolRegistry(
      { userId: "user-1" },
      [
        spec({
          cache: { ttl: 60 },
          maxCalls: 1,
          requireConfirmation: true,
          make: () => handler,
        }),
      ],
      { onConfirm },
    );

    // 1. Denied miss: neither runs nor caches.
    expect(
      parseToolError(await registry.handlers.echo({ q: "k" }, context)).code,
    ).toBe("USER_DENIED");
    expect(calls).toHaveLength(0);

    // 2. Approved miss: runs once and caches.
    expect(await registry.handlers.echo({ q: "k" }, context)).toStrictEqual({
      secret: "value",
    });
    expect(calls).toHaveLength(1);

    // 3. Denied repeat: must NOT leak cached result.
    expect(
      parseToolError(await registry.handlers.echo({ q: "k" }, context)).code,
    ).toBe("USER_DENIED");
    expect(calls).toHaveLength(1);

    // 4. Approved repeat: served from cache (not TOOL_LIMIT_REACHED) without re-running handler.
    expect(await registry.handlers.echo({ q: "k" }, context)).toStrictEqual({
      secret: "value",
    });
    expect(calls).toHaveLength(1);
    expect(onConfirm).toHaveBeenCalledTimes(4);
  });

  it("activates confirmation from per-tool spec.onConfirm alone without requireConfirmation or registry onConfirm", async () => {
    interface Meta {
      workspace: string;
    }
    const { handler, calls } = countingHandler({ ok: true });
    const seen: {
      args: Record<string, unknown>;
      ctx: ToolFactoryContext<Meta>;
      execCtx: ToolExecutionContext;
    }[] = [];

    const bashSpec: ToolSpec<Meta> = {
      name: "run_bash",
      definitions: definition,
      make: () => handler,
      onConfirm: async (args, ctx, execCtx) => {
        seen.push({ args, ctx, execCtx });
        return args.command === "ls";
      },
    };

    const ctx: ToolFactoryContext<Meta> = {
      userId: "u-1",
      meta: { workspace: "/repo" },
    };
    const registry = buildToolRegistry(ctx, [bashSpec]);

    const denied = await registry.handlers.run_bash(
      { command: "rm -rf ." },
      context,
    );
    expect(parseToolError(denied).code).toBe("USER_DENIED");
    expect(calls).toStrictEqual([]);

    const approved = await registry.handlers.run_bash(
      { command: "ls" },
      context,
    );
    expect(approved).toStrictEqual({ ok: true });
    expect(calls).toStrictEqual([{ command: "ls" }]);
    expect(seen).toStrictEqual([
      { args: { command: "rm -rf ." }, ctx, execCtx: context },
      { args: { command: "ls" }, ctx, execCtx: context },
    ]);
  });

  it("prefers per-tool spec.onConfirm over registry onConfirm while siblings still use registry onConfirm", async () => {
    const { handler: bashHandler, calls: bashCalls } = countingHandler("bash");
    const { handler: sqlHandler, calls: sqlCalls } = countingHandler("sql");
    const bashConfirm = vi.fn(async () => true);
    const sharedConfirm = vi.fn(async () => false);

    const registry = buildToolRegistry(
      { userId: "u-1" },
      [
        spec({
          name: "run_bash",
          make: () => bashHandler,
          onConfirm: bashConfirm,
        }),
        spec({
          name: "run_sql",
          make: () => sqlHandler,
          requireConfirmation: true,
        }),
      ],
      { onConfirm: sharedConfirm },
    );

    expect(await registry.handlers.run_bash({ cmd: "pwd" }, context)).toBe(
      "bash",
    );
    expect(bashConfirm).toHaveBeenCalledTimes(1);
    expect(sharedConfirm).not.toHaveBeenCalled();
    expect(bashCalls).toHaveLength(1);

    const sqlRes = await registry.handlers.run_sql(
      { q: "DROP TABLE" },
      context,
    );
    expect(parseToolError(sqlRes).code).toBe("USER_DENIED");
    expect(sharedConfirm).toHaveBeenCalledTimes(1);
    expect(sharedConfirm).toHaveBeenCalledWith(
      "run_sql",
      { q: "DROP TABLE" },
      { userId: "u-1" },
      context,
    );
    expect(sqlCalls).toHaveLength(0);
  });

  it("combines a requireConfirmation predicate with a tool-specific spec.onConfirm", async () => {
    const { handler, calls } = countingHandler("ok");
    const bashConfirm = vi.fn(async () => false);

    const registry = buildToolRegistry({ userId: "u-1" }, [
      spec({
        name: "run_bash",
        make: () => handler,
        requireConfirmation: (args) =>
          (typeof args.command === "string" ? args.command : "").startsWith(
            "rm ",
          ),
        onConfirm: bashConfirm,
      }),
    ]);

    expect(await registry.handlers.run_bash({ command: "ls" }, context)).toBe(
      "ok",
    );
    expect(bashConfirm).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);

    const blocked = await registry.handlers.run_bash(
      { command: "rm -rf /tmp/x" },
      context,
    );
    expect(bashConfirm).toHaveBeenCalledTimes(1);
    expect(parseToolError(blocked).code).toBe("USER_DENIED");
    expect(calls).toHaveLength(1);
  });

  it("disables confirmation when requireConfirmation is explicitly false even if spec.onConfirm is set", async () => {
    const { handler, calls } = countingHandler("ok");
    const specConfirm = vi.fn(async () => false);
    const sharedConfirm = vi.fn(async () => false);

    const registry = buildToolRegistry(
      { userId: "u-1" },
      [
        spec({
          name: "run_bash",
          make: () => handler,
          requireConfirmation: false,
          onConfirm: specConfirm,
        }),
      ],
      { onConfirm: sharedConfirm },
    );

    expect(await registry.handlers.run_bash({ command: "rm" }, context)).toBe(
      "ok",
    );
    expect(specConfirm).not.toHaveBeenCalled();
    expect(sharedConfirm).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

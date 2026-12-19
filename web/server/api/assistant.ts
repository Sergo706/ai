import {
  streamText,
  convertToModelMessages,
  wrapLanguageModel,
  type UIMessage,
} from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";

const MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemma-4-31b-it",
] as const;

type GoogleModel = ReturnType<ReturnType<typeof createGoogleGenerativeAI>>;

function formatErr(err: unknown) {
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    return {
      name: e.name,
      message: e.message,
      statusCode: e.statusCode,
      url: e.url,
      responseBody: e.responseBody,
      isRetryable: e.isRetryable,
      cause: e.cause,
    };
  }
  return err;
}

function createFallbackModel(models: GoogleModel[]) {
  const [primary, ...backups] = models;

  if (!primary) {
    throw new Error("createFallbackModel requires at least one model");
  }

  const tryAll = async <R>(
    op: "generate" | "stream",
    call: (m: GoogleModel) => PromiseLike<R>,
  ): Promise<R> => {
    let lastErr: unknown;
    for (const m of [primary, ...backups]) {
      console.log(`[Assistant] ${op}: trying model ${m.modelId}`);
      try {
        const res = await call(m);
        console.log(`[Assistant] ${op}: model ${m.modelId} started`);
        return res;
      } catch (err) {
        console.error(
          `[Assistant] ${op}: model ${m.modelId} failed`,
          formatErr(err),
        );
        lastErr = err;
      }
    }
    console.error(`[Assistant] ${op}: all models failed`, formatErr(lastErr));
    throw lastErr;
  };

  return wrapLanguageModel({
    model: primary,
    middleware: {
      specificationVersion: primary.specificationVersion,
      wrapGenerate: ({ params }) =>
        tryAll("generate", (m) => m.doGenerate(params)),
      wrapStream: ({ params }) => tryAll("stream", (m) => m.doStream(params)),
    },
  });
}

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig(event);
  const key = (config.googleApiKey as string | undefined)?.trim() ?? "";

  console.log("[Assistant] request received", {
    hasKey: Boolean(key),
    keyLength: key.length,
  });

  if (!key) {
    console.error(
      "[Assistant] Missing NUXT_GOOGLE_API_KEY / runtimeConfig.googleApiKey",
    );
    throw createError({
      statusCode: 500,
      statusMessage: "Server Error. Try again later",
    });
  }

  const google = createGoogleGenerativeAI({ apiKey: key });
  const model = createFallbackModel(MODELS.map((id) => google(id)));

  const body = await readBody<{ messages: UIMessage[] }>(event);
  console.log("[Assistant] parsed body", {
    messageCount: body.messages.length,
  });

  let defaults: Awaited<ReturnType<typeof getAssistantDefaultOptions>>;
  try {
    defaults = await getAssistantDefaultOptions(event);
    console.log("[Assistant] loaded default options", {
      tools: Object.keys(defaults.tools),
      maxOutputTokens: defaults.maxOutputTokens,
    });
  } catch (err) {
    console.error(
      "[Assistant] getAssistantDefaultOptions failed (MCP or runtime error)",
      formatErr(err),
      err,
    );
    throw err;
  }

  const modelMessages = await convertToModelMessages(body.messages);
  console.log("[Assistant] starting streamText", {
    modelMessageCount: modelMessages.length,
    models: MODELS,
  });

  return createAssistantResponse(
    streamText({
      ...defaults,
      model,
      messages: modelMessages,
      maxRetries: 3,
      onStepFinish: (step) => {
        console.log("[Assistant] step finished", {
          finishReason: step.finishReason,
          toolCalls: step.toolCalls.map((t) => t.toolName),
          toolResults: step.toolResults.length,
          textLength: step.text.length,
          usage: step.usage,
        });
      },
      onAbort: () => {
        console.warn("[Assistant] stream aborted");
        defaults.onAbort();
      },
      onError: (payload) => {
        console.error(
          "[Assistant] streamText onError",
          formatErr(payload.error),
          payload.error,
        );
        defaults.onError(payload);
      },
    }),
  );
});

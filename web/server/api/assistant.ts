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

function createFallbackModel(models: GoogleModel[]) {
  const [primary, ...backups] = models;

  if (!primary) {
    throw new Error("createFallbackModel requires at least one model");
  }

  const tryAll = async <R>(
    call: (m: GoogleModel) => PromiseLike<R>,
  ): Promise<R> => {
    let lastErr: unknown;
    for (const m of [primary, ...backups]) {
      try {
        return await call(m);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  };

  return wrapLanguageModel({
    model: primary,
    middleware: {
      specificationVersion: primary.specificationVersion,
      wrapGenerate: ({ params }) => tryAll((m) => m.doGenerate(params)),
      wrapStream: ({ params }) => tryAll((m) => m.doStream(params)),
    },
  });
}

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig(event);
  const key = (config.googleApiKey as string | undefined)?.trim();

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
  const defaults = await getAssistantDefaultOptions(event);

  return createAssistantResponse(
    streamText({
      ...defaults,
      model,
      messages: await convertToModelMessages(body.messages),
      maxRetries: 3,
    }),
  );
});

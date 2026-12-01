import type {
  LinkPreviewClient,
  LinkPreviewClientOptions,
} from "@steipete/summarize-core/content";
import { getConfiguration } from "../../../../../config/config";
import { loadPeer } from "../../../../../utils/loadPeerDepend";
import { createExtractionFetch } from "./fetch";

type ContentPeer = typeof import("@steipete/summarize-core/content");

async function summarizeContent(): Promise<ContentPeer> {
  return loadPeer<ContentPeer>(
    "@steipete/summarize-core/content",
    "the extractor tool",
  );
}

function clientEnv(): Record<string, string | undefined> {
  const { extractor } = getConfiguration();
  const WHISPER_CPP_BINARY = extractor?.whisperCppBin ?? "";
  const WHISPER_CPP_MODEL_PATH = extractor?.whisperCppModelPath ?? "";
  const DISABLE_LOCAL_WHISPER = extractor?.disableLocalWhisper ?? false;
  const REMOTE_MEDIA_MAX_BYTES = extractor?.remoteMediaMaxBytes;

  return {
    ...process.env,
    ...(WHISPER_CPP_BINARY === ""
      ? {}
      : { SUMMARIZE_WHISPER_CPP_BINARY: WHISPER_CPP_BINARY }),
    ...(WHISPER_CPP_MODEL_PATH === ""
      ? {}
      : { SUMMARIZE_WHISPER_CPP_MODEL_PATH: WHISPER_CPP_MODEL_PATH }),
    ...(DISABLE_LOCAL_WHISPER
      ? { SUMMARIZE_DISABLE_LOCAL_WHISPER_CPP: "1" }
      : {}),
    ...(REMOTE_MEDIA_MAX_BYTES === undefined
      ? {}
      : { SUMMARIZE_REMOTE_MEDIA_MAX_BYTES: String(REMOTE_MEDIA_MAX_BYTES) }),
  };
}

function configuredTranscription():
  LinkPreviewClientOptions["transcription"] | undefined {
  const t = getConfiguration().extractor?.transcription;
  if (!t) return undefined;

  const result: NonNullable<LinkPreviewClientOptions["transcription"]> = {
    ...(t.openaiApiKey !== undefined ? { openaiApiKey: t.openaiApiKey } : {}),
    ...(t.groqApiKey !== undefined ? { groqApiKey: t.groqApiKey } : {}),
    ...(t.geminiApiKey !== undefined ? { geminiApiKey: t.geminiApiKey } : {}),
    ...(t.geminiModel !== undefined ? { geminiModel: t.geminiModel } : {}),
    ...(t.deepgramApiKey !== undefined
      ? { deepgramApiKey: t.deepgramApiKey }
      : {}),
    ...(t.assemblyaiApiKey !== undefined
      ? { assemblyaiApiKey: t.assemblyaiApiKey }
      : {}),
    ...(t.elevenlabsApiKey !== undefined
      ? { elevenlabsApiKey: t.elevenlabsApiKey }
      : {}),
    ...(t.falApiKey !== undefined ? { falApiKey: t.falApiKey } : {}),
  };

  return Object.keys(result).length > 0 ? result : undefined;
}

let cachedClient: LinkPreviewClient | undefined;

export async function summarizeClient(): Promise<LinkPreviewClient> {
  if (cachedClient) return cachedClient;
  const { extractor } = getConfiguration();

  const YT_DLP_PATH = extractor?.ytDlpBin;
  const transcription = configuredTranscription();
  const options: LinkPreviewClientOptions = {
    env: clientEnv(),
    fetch: createExtractionFetch(),
    ytDlpPath: YT_DLP_PATH ?? null,
    scrapeWithFirecrawl: null,
    ...(transcription ? { transcription } : {}),
  };

  const { createLinkPreviewClient } = await summarizeContent();
  cachedClient = createLinkPreviewClient(options);
  return cachedClient;
}

export function resetSummarizeClient(): void {
  cachedClient = undefined;
}

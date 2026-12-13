import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, it } from "vitest";

import { getConfiguration } from "../../src/config/config";

const execFileAsync = promisify(execFile);


export const WHISPER_BIN =
  process.env.WHISPER_CPP_BIN ?? "/usr/local/bin/whisper-cli";

export const WHISPER_MODEL =
  process.env.WHISPER_CPP_MODEL_PATH ??
  "/home/sergio/test/whisper.cpp/models/ggml-small.bin";

export const WHISPER_VAD_MODEL =
  process.env.WHISPER_CPP_VAD_MODEL_PATH ??
  "/home/sergio/test/whisper.cpp/models/ggml-silero-v6.2.0.bin";

const ciValue = process.env.CI;
const isCi =
  ciValue !== undefined &&
  ciValue !== "" &&
  ciValue !== "false" &&
  ciValue !== "0";


export const whisperAvailable =
  !isCi &&
  existsSync(WHISPER_BIN) &&
  existsSync(WHISPER_MODEL) &&
  existsSync(WHISPER_VAD_MODEL);

type DescribeFn = (name: string, fn: () => void) => void;
type ItFn = (name: string, fn: () => void | Promise<void>) => void;


export const describeIfWhisper: DescribeFn = whisperAvailable
  ? describe
  : describe.skip;

export const itIfWhisper: ItFn = whisperAvailable ? it : it.skip;
export interface WhisperConfigState {
  bin?: string;
  modelPath?: string;
  vadModelPath?: string;
}

export function readWhisperConfig(): WhisperConfigState {
  const extractor = getConfiguration().extractor;
  return {
    bin: extractor?.whisperCppBin,
    modelPath: extractor?.whisperCppModelPath,
    vadModelPath: extractor?.whisperCppModelVadPath,
  };
}

export function restoreWhisperConfig(state: WhisperConfigState): void {
  const extractor = getConfiguration().extractor;
  if (!extractor) return;

  if (state.bin === undefined) delete extractor.whisperCppBin;
  else extractor.whisperCppBin = state.bin;

  if (state.modelPath === undefined) delete extractor.whisperCppModelPath;
  else extractor.whisperCppModelPath = state.modelPath;

  if (state.vadModelPath === undefined) delete extractor.whisperCppModelVadPath;
  else extractor.whisperCppModelVadPath = state.vadModelPath;
}


export function installWhisperConfig(): void {
  const extractor = getConfiguration().extractor;
  if (!extractor) {
    throw new Error("The test configuration has no extractor section.");
  }

  extractor.whisperCppBin = WHISPER_BIN;
  extractor.whisperCppModelPath = WHISPER_MODEL;
  extractor.whisperCppModelVadPath = WHISPER_VAD_MODEL;
}

export function clearWhisperConfig(): void {
  const extractor = getConfiguration().extractor;
  if (!extractor) return;

  delete extractor.whisperCppBin;
  delete extractor.whisperCppModelPath;
  delete extractor.whisperCppModelVadPath;
}

const speechCache = new Map<string, Buffer>();


export async function makeSpeechWav(text: string): Promise<Buffer> {
  const cached = speechCache.get(text);
  if (cached) return cached;

  const dir = await mkdtemp(join(tmpdir(), "ai-speech-"));
  const out = join(dir, "speech.wav");

  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `flite=text='${text}':voice=slt`,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        out,
      ],
      { timeout: 30_000 },
    );

    const bytes = await readFile(out);
    speechCache.set(text, bytes);
    return bytes;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

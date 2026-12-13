/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exists } from "@riavzon/utils/server";
import {
  ParsedSegment,
  ParsedTranscription,
  ParsedWord,
  ParseWhisperOptions,
  Whisper,
  WhisperOffsets,
  WhisperTimestamps,
  WhisperToken,
} from "./types";
import { getConfiguration } from "~~/src/config";

interface Config {
  bin?: string;
  modelPath?: string;
  vadModelPath?: string;
  threads?: number;
  useGpu?: boolean;
  gpuDevice?: number;
}

function spawnRun(
  command: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(
        new Error(
          `${command} exited with code ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
        ),
      );
    });
  });
}

export class WhisperCliRunner {
  private config?: Config;
  private bin: string;
  private log = getConfiguration().logger;

  constructor(config?: Config) {
    this.config = config;
    this.bin = config?.bin ?? "whisper-cli";
  }

  private readonly defaultArgs = [
    "--output-json-full",
    "--split-on-word",
    "--max-context",
    "64",
    "--beam-size",
    "1",
    "--best-of",
    "1",
    "--no-prints",
  ];

  private buildArgs(baseArgs: string[], enableVad = true): string[] {
    const runtimeArgs = [...baseArgs];
    const modelPath = this.config?.modelPath ?? process.env.WHISPER_MODEL_PATH;
    const vadModelPath =
      this.config?.vadModelPath ?? process.env.WHISPER_VAD_MODEL_PATH;

    if (!modelPath) {
      this.log.error("No whisper model path is configured");
      throw new Error("No whisper model path is configured");
    }

    runtimeArgs.push("--model", modelPath);
    runtimeArgs.push("--threads", this.config?.threads?.toString() ?? "2");

    if (enableVad && vadModelPath) {
      runtimeArgs.push(
        "--vad",
        "--vad-model",
        vadModelPath,
        "--vad-min-silence-duration-ms",
        "150",
      );
    }

    if (this.config?.useGpu) {
      runtimeArgs.push("--device", (this.config.gpuDevice ?? 0).toString());
    } else {
      runtimeArgs.push("--no-gpu");
    }

    return runtimeArgs;
  }

  private SPECIAL_TOKEN_REGEX = /^\[_.*_\]$/;
  private PUNCTUATION_ONLY_REGEX = /^[.,!?;:…'"()[\]{}\-—]+$/;

  private formatSrtTimestamp(ms: number): string {
    const clamped = Math.max(0, Math.round(ms));
    const hours = Math.floor(clamped / 3_600_000);
    const minutes = Math.floor((clamped % 3_600_000) / 60_000);
    const seconds = Math.floor((clamped % 60_000) / 1_000);
    const milliseconds = clamped % 1_000;

    const pad = (n: number, len = 2) => n.toString().padStart(len, "0");
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(milliseconds, 3)}`;
  }

  private isSpecialToken(
    token: WhisperToken,
    isMultilingual: boolean,
  ): boolean {
    const eotTokenId = isMultilingual ? 50257 : 50256;
    return (
      token.id >= eotTokenId || this.SPECIAL_TOKEN_REGEX.test(token.text.trim())
    );
  }

  private isPunctuationToken(text: string): boolean {
    return this.PUNCTUATION_ONLY_REGEX.test(text.trim());
  }

  private parseWhisperOutput(
    raw: Whisper,
    options: ParseWhisperOptions = {},
  ): ParsedTranscription {
    const { attachPunctuation = true, extendWordTimingToPunctuation = false } =
      options;

    const isMultilingual = raw.model.multilingual ?? true;
    const parsedSegments: ParsedSegment[] = [];
    const allWords: ParsedWord[] = [];

    for (const segment of raw.transcription) {
      const validTokens = segment.tokens.filter(
        (t) => !this.isSpecialToken(t, isMultilingual) && t.text.length > 0,
      );

      if (validTokens.length === 0) continue;

      const firstTokenOffset = validTokens[0].offsets.from;
      const isRelativeVadOffset =
        segment.offsets.from > 0 && firstTokenOffset < segment.offsets.from;
      const baseOffsetMs = isRelativeVadOffset
        ? segment.offsets.from - firstTokenOffset
        : 0;

      interface WordAccumulator {
        rawText: string;
        offsets: WhisperOffsets;
        wordProbs: number[];
        tokenIds: number[];
      }

      const segmentWords: WordAccumulator[] = [];

      for (const token of validTokens) {
        const correctedFrom = Math.min(
          Math.max(segment.offsets.from, token.offsets.from + baseOffsetMs),
          segment.offsets.to,
        );
        const correctedTo = Math.min(
          Math.max(correctedFrom, token.offsets.to + baseOffsetMs),
          segment.offsets.to,
        );

        const startsWithSpace = token.text.startsWith(" ");
        const isPunct = this.isPunctuationToken(token.text);
        const isOpeningPunct =
          startsWithSpace && /^[([{"'“‘]+$/.test(token.text.trim());
        const prevWord = segmentWords[segmentWords.length - 1];

        if (isPunct && !isOpeningPunct && prevWord && attachPunctuation) {
          prevWord.rawText += token.text;
          prevWord.tokenIds.push(token.id);
          if (extendWordTimingToPunctuation) {
            prevWord.offsets.to = Math.max(prevWord.offsets.to, correctedTo);
          }
          continue;
        }

        if (!startsWithSpace && !isPunct && prevWord) {
          prevWord.rawText += token.text;
          prevWord.offsets.to = Math.max(prevWord.offsets.to, correctedTo);
          prevWord.wordProbs.push(token.p);
          prevWord.tokenIds.push(token.id);
          continue;
        }

        segmentWords.push({
          rawText: token.text,
          offsets: { from: correctedFrom, to: correctedTo },
          wordProbs: [token.p],
          tokenIds: [token.id],
        });
      }

      const finalizedSegmentWords: ParsedWord[] = segmentWords.map((acc) => {
        const avgConfidence =
          acc.wordProbs.reduce((sum, p) => sum + p, 0) / acc.wordProbs.length;

        const timestamps: WhisperTimestamps = {
          from: this.formatSrtTimestamp(acc.offsets.from),
          to: this.formatSrtTimestamp(acc.offsets.to),
        };

        return {
          word: acc.rawText.trim(),
          rawText: acc.rawText,
          offsets: acc.offsets,
          timestamps,
          confidence: Number(avgConfidence.toFixed(6)),
          tokenIds: acc.tokenIds,
        };
      });

      allWords.push(...finalizedSegmentWords);

      parsedSegments.push({
        text: segment.text.trim(),
        offsets: segment.offsets,
        timestamps: segment.timestamps,
        words: finalizedSegmentWords,
      });
    }

    return {
      language: raw.result.language,
      fullText: parsedSegments.map((s) => s.text).join(" "),
      segments: parsedSegments,
      words: allWords,
    };
  }

  async transcribe(
    audioPath: string,
    isLongAudio: boolean,
    language?: string,
    prompt?: string,
    extraArgs: string[] = [],
  ) {
    if (!(await exists(audioPath))) {
      this.log.error(`Cannot find or access ${audioPath}`);
      throw new Error(`Cannot find or access ${audioPath}`);
    }

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "whisper-cli-"));
    const outputPrefix = path.join(tempDir, "transcription");

    const input = [
      "--output-file",
      outputPrefix,
      "--language",
      language ?? "auto",
      "--file",
      audioPath,
    ];

    if (prompt) input.push("--prompt", prompt);

    const commandArgs = this.buildArgs(
      [...this.defaultArgs, ...input, ...extraArgs],
      isLongAudio,
    );

    try {
      const { stdout, stderr } = await spawnRun(this.bin, commandArgs);
      this.log.debug({ stdout, stderr }, "whisper-cli finished");

      const now = new Date().toISOString();
      const jsonPath = `${outputPrefix}.json`;
      const raw = await readFile(jsonPath, "utf8").catch(() => {
        throw new Error(
          `whisper-cli did not produce ${jsonPath}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
        );
      });
      const rawJson = JSON.parse(raw) as Whisper;
      const parsed = this.parseWhisperOutput(rawJson);

      return {
        ok: true,
        date: now,
        data: parsed,
      };
    } catch (err) {
      this.log.error({ err }, "Error transcribing file");
      throw err;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(
        (cleanupErr: unknown) => {
          this.log.warn(
            { cleanupErr, tempDir },
            "Failed to clean whisper temp dir",
          );
        },
      );
    }
  }
}

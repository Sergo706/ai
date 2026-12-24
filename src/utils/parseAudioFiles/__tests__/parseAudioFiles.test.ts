import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  clearFfmpegConfig,
  clearWhisperConfig,
  describeIfWhisper,
  installFfmpegConfig,
  installWhisperConfig,
  itIfMp4,
  itIfWhisper,
  makeSpeechMp4,
  makeSpeechWav,
  readFfmpegConfig,
  readWhisperConfig,
  restoreFfmpegConfig,
  restoreWhisperConfig,
  WHISPER_BIN,
  WHISPER_MODEL,
  WHISPER_VAD_MODEL,
} from "~~/test/test-utils/whisper";
import {
  makeFile,
  MP4_HEADER_BYTES,
  PNG_BYTES,
  toDataUri,
  WAV_BYTES,
} from "~~/test/test-utils/media";
import { libLog } from "~~/test/test-utils/logger";
import {
  startHttpServer,
  type HttpServerHandle,
} from "~~/test/test-utils/httpServer";
import { getConfiguration } from "~~/src/config";
import {
  isWhisperConfigured,
  parseAudioFiles,
  requireWhisperConfig,
  type AudioInput,
  type AudioResults,
  type ParseAudioOptions,
} from "../parseAudioFiles";

vi.setConfig({ testTimeout: 90_000 });

const originalWhisperConfig = readWhisperConfig();

beforeAll(() => {
  installWhisperConfig();
});

afterAll(() => {
  restoreWhisperConfig(originalWhisperConfig);
});

function entry(files: AudioInput[number]["files"], isLongAudioFile = false) {
  return { files, isLongAudioFile };
}

async function parseOnce(
  inputs: AudioInput,
  options: ParseAudioOptions = {},
): Promise<AudioResults> {
  const result = await parseAudioFiles(inputs, options);
  try {
    return result;
  } finally {
    await result.cleanup();
  }
}

describe("requireWhisperConfig", () => {
  it("returns the configured whisper paths", () => {
    expect(requireWhisperConfig()).toEqual({
      bin: WHISPER_BIN,
      modelPath: WHISPER_MODEL,
      vadModelPath: WHISPER_VAD_MODEL,
    });
  });

  it("throws when any whisper path is missing", () => {
    const state = readWhisperConfig();

    try {
      clearWhisperConfig();
      expect(() => requireWhisperConfig()).toThrow(/Configure whisper\.cpp/);
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("reports whether whisper is configured without throwing", () => {
    expect(isWhisperConfigured()).toBe(true);

    const state = readWhisperConfig();

    try {
      clearWhisperConfig();
      expect(isWhisperConfigured()).toBe(false);
    } finally {
      restoreWhisperConfig(state);
    }
  });
});

describe("parseAudioFiles validation", () => {
  it("accepts an empty batch without a whisper configuration", async () => {
    const state = readWhisperConfig();

    try {
      clearWhisperConfig();

      const result = await parseAudioFiles([]);

      expect(result.results).toEqual([]);
      expect(result.errors).toEqual([]);
      await expect(result.cleanup()).resolves.toBeUndefined();
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it.each([0, -1, 1.5, Number.NaN])(
    "rejects concurrency %s",
    async (concurrency) => {
      await expect(parseAudioFiles([], { concurrency })).rejects.toThrow(
        "concurrency must be a positive integer",
      );
    },
  );

  it("reports an empty string", async () => {
    const { results, errors } = await parseOnce([entry("   ")]);

    expect(results).toEqual([]);
    expect(errors).toEqual([
      { filename: "audio_0", reason: "Empty audio string" },
    ]);
  });

  it("rejects unsupported string schemes", async () => {
    const input = "ftp://example.com/voice.mp3";
    const { errors } = await parseOnce([entry(input)]);

    expect(errors).toEqual([
      {
        filename: input,
        reason:
          "Unsupported string input: expected an http(s):// URL or data:<mime>;base64,... URI",
      },
    ]);
  });

  it("reports invalid http URLs", async () => {
    const { errors } = await parseOnce([entry("http://")]);

    expect(errors).toEqual([
      { filename: "http://", reason: "Invalid URL syntax" },
    ]);
  });

  it("reports a data URI without a comma", async () => {
    const { errors } = await parseOnce([entry("data:audio/wav;base64")]);

    expect(errors).toEqual([
      {
        filename: "audio_0_data_uri",
        reason: "Malformed data URI: missing comma separator",
      },
    ]);
  });

  it("reports a malformed base64 data URI", async () => {
    const { errors } = await parseOnce([entry("data:audio/wav;base64,!!!!")]);

    expect(errors).toEqual([
      {
        filename: "audio_0_data_uri",
        reason: "Malformed Base64 payload in data URI",
      },
    ]);
  });

  it("reports an empty binary input", async () => {
    const { errors } = await parseOnce([entry(Buffer.alloc(0))]);

    expect(errors).toEqual([
      { filename: "audio_0", reason: "Empty audio buffer" },
    ]);
  });

  it("reports bytes that are not an audio format", async () => {
    const { errors } = await parseOnce([entry(PNG_BYTES)]);

    expect(errors).toEqual([
      {
        filename: "audio_0",
        reason: "Unrecognized or non-audio binary format",
      },
    ]);
  });

  it("reports a detected but disallowed audio format", async () => {
    const flac = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(16)]);
    const { errors } = await parseOnce([entry(flac)]);

    expect(errors).toEqual([
      {
        filename: "audio_0",
        reason:
          'Unsupported audio format "audio/flac" (allowed: audio/mpeg, audio/wav, audio/mp4, audio/ogg)',
      },
    ]);
  });

  it("honours a custom allow list", async () => {
    const { errors } = await parseOnce([entry(WAV_BYTES)], {
      allowedMimes: ["audio/mpeg"],
    });

    expect(errors).toEqual([
      {
        filename: "audio_0",
        reason: 'Unsupported audio format "audio/wav" (allowed: audio/mpeg)',
      },
    ]);
  });

  it("rejects a File over the byte cap before reading it", async () => {
    const file = makeFile("big.wav", "audio/wav", WAV_BYTES);
    const { errors } = await parseOnce([entry(file)], { maxBytes: 4 });

    expect(errors).toEqual([
      {
        filename: "big.wav",
        reason: `Audio exceeds max size of 4 bytes (got ${String(WAV_BYTES.byteLength)} bytes)`,
      },
    ]);
  });

  it("rejects a Buffer over the byte cap", async () => {
    const { errors } = await parseOnce([entry(WAV_BYTES)], { maxBytes: 4 });

    expect(errors).toEqual([
      {
        filename: "audio_0",
        reason: `Audio exceeds max size of 4 bytes (got ${String(WAV_BYTES.byteLength)} bytes)`,
      },
    ]);
  });

  it("keeps results and errors aligned with input order across chunks", async () => {
    const flac = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(16)]);
    const { errors } = await parseOnce(
      [entry(Buffer.alloc(0)), entry(PNG_BYTES), entry(flac)],
      { concurrency: 2 },
    );

    expect(errors).toEqual([
      { filename: "audio_0", reason: "Empty audio buffer" },
      {
        filename: "audio_1",
        reason: "Unrecognized or non-audio binary format",
      },
      {
        filename: "audio_2",
        reason:
          'Unsupported audio format "audio/flac" (allowed: audio/mpeg, audio/wav, audio/mp4, audio/ogg)',
      },
    ]);
  });

  it("reports a whisper failure for a valid clip", async () => {
    const state = readWhisperConfig();
    const extractor = getConfiguration().extractor;
    if (!extractor) throw new Error("The test configuration has no extractor.");

    extractor.whisperCppBin = "false";
    extractor.whisperCppModelPath = "/does/not/matter.bin";
    extractor.whisperCppModelVadPath = "/does/not/matter-vad.bin";

    try {
      const file = makeFile("bad.wav", "audio/wav", WAV_BYTES);
      const { results, errors } = await parseOnce([entry(file)]);

      expect(results).toEqual([]);
      expect(errors).toEqual([
        { filename: "bad.wav", reason: "false exited with code 1" },
      ]);
    } finally {
      restoreWhisperConfig(state);
    }
  });

  it("logs a warning and skips MP4/M4A files cleanly when extractor.ffmpegBin is unset", async () => {
    const ffmpegState = readFfmpegConfig();
    clearFfmpegConfig();

    try {
      const { results, errors } = await parseOnce([
        entry(makeFile("demo.mp4", "video/mp4", MP4_HEADER_BYTES)),
      ]);

      expect(results).toEqual([]);
      expect(errors).toEqual([]);
      expect(libLog.warn).toHaveBeenCalledWith(
        { filename: "demo.mp4" },
        "ffmpeg is not configured; skipping MP4/M4A file",
      );
    } finally {
      restoreFfmpegConfig(ffmpegState);
    }
  });

  it("removes a self-created temp directory on cleanup", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "audio-scratch-"));
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;

    try {
      const result = await parseAudioFiles([entry(Buffer.alloc(0))]);

      expect(await readdir(scratch)).toHaveLength(1);

      await result.cleanup();

      expect(await readdir(scratch)).toEqual([]);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;

      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe("parseAudioFiles over HTTP", () => {
  let server: HttpServerHandle | undefined;

  afterAll(async () => {
    await server?.close();
  });

  it("fetches a URL and keeps the filename from its path", async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(WAV_BYTES);
    });

    const { errors } = await parseOnce([entry(`${server.url}/voice.wav`)], {
      allowedMimes: ["audio/mpeg"],
    });

    expect(errors).toEqual([
      {
        filename: "voice.wav",
        reason: 'Unsupported audio format "audio/wav" (allowed: audio/mpeg)',
      },
    ]);
  });

  it("does not fetch a remote URL when fetchRemoteUrls is false", async () => {
    let requests = 0;
    server = await startHttpServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(WAV_BYTES);
    });

    const { results, errors } = await parseOnce(
      [entry(`${server.url}/voice.wav`)],
      { fetchRemoteUrls: false },
    );

    expect(results).toEqual([]);
    expect(errors).toEqual([
      { filename: "voice.wav", reason: "Remote audio fetching is disabled" },
    ]);
    expect(requests).toBe(0);
  });

  it("still processes data URIs when remote fetching is disabled", async () => {
    const { errors } = await parseOnce(
      [entry(toDataUri("image/png", PNG_BYTES))],
      { fetchRemoteUrls: false },
    );

    expect(errors).toEqual([
      {
        filename: "audio_0_data_uri",
        reason: "Unrecognized or non-audio binary format",
      },
    ]);
  });

  it("rejects a non-2xx response", async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(404).end("missing");
    });

    const { errors } = await parseOnce([entry(`${server.url}/missing.wav`)]);

    expect(errors).toEqual([
      {
        filename: "missing.wav",
        reason: "Failed to fetch audio URL (HTTP 404 Not Found)",
      },
    ]);
  });

  it("rejects a Content-Length over the byte cap", async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(WAV_BYTES.byteLength),
      });
      res.end(WAV_BYTES);
    });

    const { errors } = await parseOnce([entry(`${server.url}/voice.wav`)], {
      maxBytes: 4,
    });

    expect(errors).toEqual([
      {
        filename: "voice.wav",
        reason: `Remote audio exceeds max size of 4 bytes (Content-Length: ${String(WAV_BYTES.byteLength)} bytes)`,
      },
    ]);
  });

  it("rejects a streamed body over the byte cap without Content-Length", async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.write(WAV_BYTES.subarray(0, 16));
      res.end(WAV_BYTES.subarray(16));
    });

    const { errors } = await parseOnce([entry(`${server.url}/voice.wav`)], {
      maxBytes: 4,
    });

    expect(errors).toEqual([
      {
        filename: "voice.wav",
        reason: "Remote audio exceeds max size of 4 bytes",
      },
    ]);
  });

  it("rejects a response without a body", async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(204).end();
    });

    const { errors } = await parseOnce([entry(`${server.url}/empty.wav`)]);

    expect(errors).toEqual([
      {
        filename: "empty.wav",
        reason: "Remote URL returned an empty response body",
      },
    ]);
  });
});

describeIfWhisper("parseAudioFiles transcription", () => {
  let speech: Buffer;

  beforeAll(async () => {
    speech = await makeSpeechWav("the quick brown fox jumps over the lazy dog");
  });

  itIfWhisper(
    "transcribes a File and deletes it from a custom temp directory",
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "audio-custom-"));
      const file = makeFile("Call Recording.wav", "audio/wav", speech);
      const result = await parseAudioFiles([entry(file)], { tempDir });

      try {
        expect(result.errors).toEqual([]);
        expect(result.results).toHaveLength(1);

        const [audio] = result.results;

        expect(audio).toMatchObject({
          sourceName: "Call Recording.wav",
          filename: "0_Call_Recording.wav",
          mimeType: "audio/wav",
          sizeBytes: speech.byteLength,
        });
        expect(audio.transcribe.toLowerCase()).toContain("quick brown fox");
        expect(existsSync(join(tempDir, "0_Call_Recording.wav"))).toBe(true);
      } finally {
        await result.cleanup();
      }

      expect(existsSync(join(tempDir, "0_Call_Recording.wav"))).toBe(false);
      expect(existsSync(tempDir)).toBe(true);

      await rm(tempDir, { recursive: true, force: true });
    },
  );

  itIfWhisper(
    "transcribes a data URI and a remote URL with VAD enabled",
    async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "audio/wav" });
        res.end(speech);
      });

      try {
        const result = await parseAudioFiles(
          [
            entry(toDataUri("audio/wav", speech), true),
            entry(`${server.url}/remote.wav`, true),
          ],
          { concurrency: 2 },
        );

        try {
          expect(result.errors).toEqual([]);
          expect(result.results.map((audio) => audio.sourceName)).toEqual([
            "audio_0_data_uri",
            "remote.wav",
          ]);
          expect(result.results.map((audio) => audio.filename)).toEqual([
            "0_audio_0_data_uri.wav",
            "1_remote.wav",
          ]);
          expect(result.results.map((audio) => audio.mimeType)).toEqual([
            "audio/wav",
            "audio/wav",
          ]);

          for (const audio of result.results) {
            expect(audio.transcribe.toLowerCase()).toContain("quick brown fox");
          }
        } finally {
          await result.cleanup();
        }
      } finally {
        await server.close();
      }
    },
  );

  itIfMp4(
    "transcribes an MP4 video file via ffmpeg extraction and cleans up the intermediate WAV",
    async () => {
      const ffmpegState = readFfmpegConfig();
      installFfmpegConfig();

      try {
        const mp4 = await makeSpeechMp4(
          "the quick brown fox jumps over the lazy dog",
        );
        const tempDir = await mkdtemp(join(tmpdir(), "audio-mp4-custom-"));
        const file = makeFile("clip.mp4", "video/mp4", mp4);
        const result = await parseAudioFiles([entry(file)], { tempDir });

        try {
          expect(result.errors).toEqual([]);
          expect(result.results).toHaveLength(1);
          expect(result.results[0]).toMatchObject({
            sourceName: "clip.mp4",
            filename: "0_clip.m4a",
            mimeType: "audio/mp4",
            sizeBytes: mp4.byteLength,
          });
          expect(result.results[0].transcribe.toLowerCase()).toContain(
            "quick brown fox",
          );
          expect(existsSync(join(tempDir, "0_clip.m4a.wav"))).toBe(false);
          expect(existsSync(join(tempDir, "0_clip.m4a"))).toBe(true);
        } finally {
          await result.cleanup();
        }

        expect(await readdir(tempDir)).toEqual([]);
        await rm(tempDir, { recursive: true, force: true });
      } finally {
        restoreFfmpegConfig(ffmpegState);
      }
    },
  );
});

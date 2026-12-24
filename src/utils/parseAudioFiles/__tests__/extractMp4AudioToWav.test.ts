import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  clearFfmpegConfig,
  describeIfFfmpeg,
  FFMPEG_BIN,
  installFfmpegConfig,
  itIfFfmpeg,
  makeSpeechMp4,
  readFfmpegConfig,
  restoreFfmpegConfig,
} from "~~/test/test-utils/whisper";
import {
  extractMp4AudioToWav,
  isFfmpegConfigured,
  requireFfmpegBin,
} from "../extractMp4AudioToWav";

const originalFfmpegConfig = readFfmpegConfig();

beforeAll(() => {
  installFfmpegConfig();
});

afterAll(() => {
  restoreFfmpegConfig(originalFfmpegConfig);
});

describe("requireFfmpegBin and isFfmpegConfigured", () => {
  it("returns the configured ffmpeg path when set", () => {
    expect(requireFfmpegBin()).toBe(FFMPEG_BIN);
    expect(isFfmpegConfigured()).toBe(true);
  });

  it("throws from requireFfmpegBin and returns false from isFfmpegConfigured when unset", () => {
    const state = readFfmpegConfig();
    try {
      clearFfmpegConfig();
      expect(isFfmpegConfigured()).toBe(false);
      expect(() => requireFfmpegBin()).toThrow(
        "Configure ffmpeg in extractor.ffmpegBin first to transcribe MP4/M4A audio or video files.",
      );
    } finally {
      restoreFfmpegConfig(state);
    }
  });
});

describe("extractMp4AudioToWav error handling", () => {
  it("throws when extractor.ffmpegBin is unset and no explicit binary is passed", async () => {
    const state = readFfmpegConfig();
    try {
      clearFfmpegConfig();
      await expect(
        extractMp4AudioToWav("/tmp/in.mp4", "/tmp/out.wav"),
      ).rejects.toThrow(
        "Configure ffmpeg in extractor.ffmpegBin first to transcribe MP4/M4A audio or video files.",
      );
    } finally {
      restoreFfmpegConfig(state);
    }
  });

  it("surfaces a formatted error when the configured ffmpeg binary exits non-zero", async () => {
    await expect(
      extractMp4AudioToWav("/tmp/in.mp4", "/tmp/out.wav", "false"),
    ).rejects.toThrow(/^Failed to extract audio with ffmpeg/);
  });
});

describeIfFfmpeg("extractMp4AudioToWav live extraction", () => {
  itIfFfmpeg(
    "extracts a real MP4 into a 16 kHz mono PCM WAV file using extractor.ffmpegBin",
    async () => {
      const mp4 = await makeSpeechMp4("hello world");
      const dir = await mkdtemp(join(tmpdir(), "extract-mp4-test-"));
      const inputPath = join(dir, "clip.mp4");
      const outputPath = join(dir, "clip.wav");

      try {
        await writeFile(inputPath, mp4);
        const resultPath = await extractMp4AudioToWav(inputPath, outputPath);

        expect(resultPath).toBe(outputPath);
        const wav = await readFile(outputPath);
        expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
        expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
        expect(wav.readUInt16LE(22)).toBe(1); // mono channel
        expect(wav.readUInt32LE(24)).toBe(16_000); // 16 kHz sample rate
        expect(wav.byteLength).toBeGreaterThan(44);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

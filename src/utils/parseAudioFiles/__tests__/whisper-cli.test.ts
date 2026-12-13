import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  describeIfWhisper,
  makeSpeechWav,
  WHISPER_BIN,
  WHISPER_MODEL,
  WHISPER_VAD_MODEL,
} from "~~/test/test-utils/whisper";
import { WhisperCliRunner } from "../whisper-cli";

const TIMESTAMP = /^\d{2}:\d{2}:\d{2},\d{3}$/;

describeIfWhisper("WhisperCliRunner", () => {
  let dir: string;
  let shortAudio: string;
  let longAudio: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "whisper-runner-"));
    shortAudio = join(dir, "short.wav");
    longAudio = join(dir, "long.wav");

    await writeFile(
      shortAudio,
      await makeSpeechWav("the quick brown fox jumps over the lazy dog"),
    );
    await writeFile(
      longAudio,
      await makeSpeechWav(
        "The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. The five boxing wizards jump quickly.",
      ),
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function runner(): WhisperCliRunner {
    return new WhisperCliRunner({
      bin: WHISPER_BIN,
      modelPath: WHISPER_MODEL,
      vadModelPath: WHISPER_VAD_MODEL,
      threads: 1,
      useGpu: false,
    });
  }

  it("transcribes speech and reconstructs words", async () => {
    const result = await runner().transcribe(shortAudio, false, "en");

    expect(result.ok).toBe(true);
    expect(result.date).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(result.data.language).toBe("en");
    expect(result.data.fullText.toLowerCase()).toContain("quick brown fox");
    expect(result.data.segments.length).toBeGreaterThanOrEqual(1);

    const words = result.data.words.map((word) => word.word.toLowerCase());
    expect(words).toEqual(
      expect.arrayContaining(["the", "quick", "brown", "fox", "lazy", "dog."]),
    );

    for (const word of result.data.words) {
      expect(word.confidence).toBeGreaterThanOrEqual(0);
      expect(word.confidence).toBeLessThanOrEqual(1);
      expect(word.tokenIds.length).toBeGreaterThan(0);
      expect(word.offsets.from).toBeLessThanOrEqual(word.offsets.to);
      expect(word.timestamps.from).toMatch(TIMESTAMP);
      expect(word.timestamps.to).toMatch(TIMESTAMP);
      expect(word.rawText).not.toContain("[_");
    }

    for (const segment of result.data.segments) {
      expect(segment.text.length).toBeGreaterThan(0);
      expect(segment.offsets.from).toBeLessThanOrEqual(segment.offsets.to);
      expect(segment.words.length).toBeGreaterThan(0);

      for (const word of segment.words) {
        expect(word.offsets.from).toBeGreaterThanOrEqual(segment.offsets.from);
        expect(word.offsets.to).toBeLessThanOrEqual(segment.offsets.to);
      }
    }

    const nested = result.data.segments.reduce(
      (total, segment) => total + segment.words.length,
      0,
    );
    expect(result.data.words).toHaveLength(nested);
  });

  it("keeps VAD-relative token offsets inside their segment", async () => {
    const result = await runner().transcribe(longAudio, true, "en");

    expect(result.data.fullText.toLowerCase()).toContain("quick brown fox");
    expect(result.data.fullText.toLowerCase()).toContain("box");
    expect(result.data.segments.length).toBeGreaterThanOrEqual(1);

    for (const segment of result.data.segments) {
      expect(segment.offsets.from).toBeGreaterThanOrEqual(0);

      for (const word of segment.words) {
        expect(word.offsets.from).toBeGreaterThanOrEqual(0);
        expect(word.offsets.from).toBeGreaterThanOrEqual(segment.offsets.from);
        expect(word.offsets.to).toBeLessThanOrEqual(segment.offsets.to);
        expect(word.rawText).not.toContain("[_");
      }
    }
  });

  it("rejects a missing audio file", async () => {
    const missing = join(dir, "missing.wav");

    await expect(runner().transcribe(missing, false)).rejects.toThrow(
      `Cannot find or access ${missing}`,
    );
  });

  it("rejects when no model is configured", async () => {
    const previous = process.env.WHISPER_MODEL_PATH;
    delete process.env.WHISPER_MODEL_PATH;

    try {
      await expect(
        new WhisperCliRunner({ bin: WHISPER_BIN }).transcribe(
          shortAudio,
          false,
        ),
      ).rejects.toThrow("No whisper model path is configured");
    } finally {
      if (previous !== undefined) process.env.WHISPER_MODEL_PATH = previous;
    }
  });

  it("rejects when the model file cannot be loaded", async () => {
    const broken = new WhisperCliRunner({
      bin: WHISPER_BIN,
      modelPath: join(dir, "missing-model.bin"),
    });

    await expect(broken.transcribe(shortAudio, false)).rejects.toThrow(
      /model file not found|exited with code/,
    );
  });
});

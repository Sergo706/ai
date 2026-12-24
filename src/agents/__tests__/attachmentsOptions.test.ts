import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import { makeFile, PNG_BYTES } from "~~/test/test-utils/media";
import { makeSpyLogger } from "~~/test/test-utils/logger";
import {
  assertAttachmentLimits,
  prepareAttachmentInputs,
  resolveAttachmentOptions,
  toFileInput,
} from "../attachments";
import type { AttachmentInput } from "../types";
import type { FileInput } from "../../chat/attachments";

describe("resolveAttachmentOptions", () => {
  it("enables every parser with shared defaults", () => {
    expect(resolveAttachmentOptions(undefined)).toEqual({
      maxFiles: 3,
      documents: { enabled: true, maxFiles: 3, maxBytes: 10_485_760 },
      images: {
        enabled: true,
        maxFiles: 3,
        maxBytes: 10_485_760,
        imageDetail: "auto",
      },
      audio: {
        enabled: true,
        maxFiles: 3,
        maxBytes: 10_485_760,
        isLongAudioFile: false,
      },
    });
  });

  it("applies global limits to every parser", () => {
    expect(
      resolveAttachmentOptions({
        maxFiles: 2,
        maxBytes: 1_000,
        imageDetail: "high",
        concurrency: 4,
      }),
    ).toEqual({
      maxFiles: 2,
      documents: { enabled: true, maxFiles: 2, maxBytes: 1_000 },
      images: {
        enabled: true,
        maxFiles: 2,
        maxBytes: 1_000,
        imageDetail: "high",
        concurrency: 4,
      },
      audio: {
        enabled: true,
        maxFiles: 2,
        maxBytes: 1_000,
        concurrency: 4,
        isLongAudioFile: false,
      },
    });
  });

  it("applies global document options", () => {
    expect(
      resolveAttachmentOptions({
        mimeTypes: ["text/plain"],
        maxPdfPages: 2,
        documents: { enabled: true },
      }),
    ).toEqual({
      maxFiles: 3,
      documents: {
        enabled: true,
        maxFiles: 3,
        maxBytes: 10_485_760,
        mimeTypes: ["text/plain"],
        maxPdfPages: 2,
      },
      images: {
        enabled: true,
        maxFiles: 3,
        maxBytes: 10_485_760,
        imageDetail: "auto",
      },
      audio: {
        enabled: true,
        maxFiles: 3,
        maxBytes: 10_485_760,
        isLongAudioFile: false,
      },
    });
  });

  it("lets each parser override the global limits", () => {
    expect(
      resolveAttachmentOptions({
        maxFiles: 5,
        maxBytes: 1_000,
        imageDetail: "auto",
        concurrency: 2,
        documents: {
          enabled: true,
          maxFiles: 1,
          maxBytes: 10,
          mimeTypes: ["text/plain"],
          maxPdfPages: 2,
        },
        images: {
          enabled: true,
          maxFiles: 3,
          maxBytes: 20,
          allowedMimes: ["image/png"],
          fetchRemoteUrls: false,
          fetchTimeoutMs: 100,
          imageDetail: "low",
          concurrency: 1,
        },
        audio: {
          enabled: true,
          maxFiles: 4,
          maxBytes: 30,
          allowedMimes: ["audio/wav"],
          fetchRemoteUrls: false,
          fetchTimeoutMs: 200,
          concurrency: 3,
          isLongAudioFile: true,
        },
      }),
    ).toEqual({
      maxFiles: 5,
      documents: {
        enabled: true,
        maxFiles: 1,
        maxBytes: 10,
        mimeTypes: ["text/plain"],
        maxPdfPages: 2,
      },
      images: {
        enabled: true,
        maxFiles: 3,
        maxBytes: 20,
        allowedMimes: ["image/png"],
        fetchRemoteUrls: false,
        fetchTimeoutMs: 100,
        imageDetail: "low",
        concurrency: 1,
      },
      audio: {
        enabled: true,
        maxFiles: 4,
        maxBytes: 30,
        allowedMimes: ["audio/wav"],
        fetchRemoteUrls: false,
        fetchTimeoutMs: 200,
        concurrency: 3,
        isLongAudioFile: true,
      },
    });
  });

  it("keeps disabled parsers without parser-specific limits", () => {
    expect(
      resolveAttachmentOptions({
        documents: { enabled: false },
        images: { enabled: false },
        audio: { enabled: false },
      }),
    ).toEqual({
      maxFiles: 3,
      documents: { enabled: false, maxFiles: 3 },
      images: { enabled: false, maxFiles: 3, imageDetail: "auto" },
      audio: { enabled: false, maxFiles: 3, isLongAudioFile: false },
    });
  });
});

describe("toFileInput", () => {
  it("classifies a plain file by its MIME type", () => {
    const image = makeFile("a.png", "image/png", PNG_BYTES);
    const audio = makeFile("a.wav", "audio/wav", Buffer.from([0]));
    const mp4 = makeFile("clip.mp4", "video/mp4", Buffer.from([0]));
    const mp4Codecs = makeFile(
      "clip2.mp4",
      "video/mp4; codecs=avc1.42E01E,mp4a.40.2",
      Buffer.from([0]),
    );
    const mov = makeFile("clip.mov", "video/quicktime", Buffer.from([0]));
    const document = makeFile("a.txt", "text/plain", "x");

    expect(toFileInput(image)).toEqual({ type: "image", source: image });
    expect(toFileInput(audio)).toEqual({ type: "audio", source: audio });
    expect(toFileInput(mp4)).toEqual({ type: "audio", source: mp4 });
    expect(toFileInput(mp4Codecs)).toEqual({
      type: "audio",
      source: mp4Codecs,
    });
    expect(toFileInput(mov)).toEqual({ type: "document", source: mov });
    expect(toFileInput(document)).toEqual({
      type: "document",
      source: document,
    });
  });

  it("passes a tagged input through unchanged", () => {
    const tagged: AttachmentInput = {
      type: "image",
      source: "https://example.com/a.png",
    };

    expect(toFileInput(tagged)).toBe(tagged);
  });
});

describe("prepareAttachmentInputs", () => {
  it("drops disabled kinds with one warning each", () => {
    const { logger, spies } = makeSpyLogger();
    const options = resolveAttachmentOptions({
      documents: { enabled: false },
      images: { enabled: false },
      audio: { enabled: true, isLongAudioFile: true },
    });

    const image = makeFile("a.png", "image/png", PNG_BYTES);
    const document = makeFile("a.txt", "text/plain", "x");
    const audio = makeFile("a.wav", "audio/wav", Buffer.from([0]));
    const taggedAudio: AttachmentInput = {
      type: "audio",
      source: "https://example.com/a.wav",
      isLongAudioFile: false,
    };

    expect(
      prepareAttachmentInputs(
        [image, document, audio, taggedAudio],
        options,
        logger,
      ),
    ).toEqual([
      { type: "audio", source: audio, isLongAudioFile: true },
      {
        type: "audio",
        source: "https://example.com/a.wav",
        isLongAudioFile: false,
      },
    ]);
    expect(spies.warn).toHaveBeenCalledWith(
      { type: "image", count: 1 },
      "Attachment type is disabled; skipping",
    );
    expect(spies.warn).toHaveBeenCalledWith(
      { type: "document", count: 1 },
      "Attachment type is disabled; skipping",
    );
    expect(spies.warn).toHaveBeenCalledTimes(2);
  });

  it("routes plain video/mp4 files through audio enablement, defaults, and caps", () => {
    const { logger, spies } = makeSpyLogger();
    const mp4 = makeFile("demo.mp4", "video/mp4", Buffer.from([0]));

    const enabledOptions = resolveAttachmentOptions({
      audio: { enabled: true, maxFiles: 1, isLongAudioFile: true },
    });
    const prepared = prepareAttachmentInputs([mp4], enabledOptions, logger);
    expect(prepared).toEqual([
      { type: "audio", source: mp4, isLongAudioFile: true },
    ]);
    expect(() => {
      assertAttachmentLimits([prepared[0], prepared[0]], enabledOptions);
    }).toThrow("At most 1 audio files can be attached");

    const disabledOptions = resolveAttachmentOptions({
      audio: { enabled: false },
    });
    expect(prepareAttachmentInputs([mp4], disabledOptions, logger)).toEqual([]);
    expect(spies.warn).toHaveBeenCalledWith(
      { type: "audio", count: 1 },
      "Attachment type is disabled; skipping",
    );
  });

  it("returns an empty list without inputs", () => {
    const { logger } = makeSpyLogger();
    const options = resolveAttachmentOptions(undefined);

    expect(prepareAttachmentInputs(undefined, options, logger)).toEqual([]);
  });
});

describe("assertAttachmentLimits", () => {
  const document = (): FileInput => ({
    type: "document",
    source: makeFile("a.txt", "text/plain", "a"),
  });
  const image = (): FileInput => ({
    type: "image",
    source: makeFile("a.png", "image/png", PNG_BYTES),
  });
  const audio = (): FileInput => ({
    type: "audio",
    source: makeFile("a.wav", "audio/wav", Buffer.from([0])),
  });

  it("enforces the total file cap", () => {
    const options = resolveAttachmentOptions({ maxFiles: 1 });

    expect(() => {
      assertAttachmentLimits([document(), image()], options);
    }).toThrow("At most 1 files can be attached");
    expect(() => {
      assertAttachmentLimits([document()], options);
    }).not.toThrow();
  });

  it("enforces the document cap", () => {
    const options = resolveAttachmentOptions({
      documents: { enabled: true, maxFiles: 1 },
    });

    expect(() => {
      assertAttachmentLimits([document(), document()], options);
    }).toThrow("At most 1 document files can be attached");
  });

  it("enforces the image cap", () => {
    const options = resolveAttachmentOptions({
      images: { enabled: true, maxFiles: 1 },
    });

    expect(() => {
      assertAttachmentLimits([image(), image()], options);
    }).toThrow("At most 1 image files can be attached");
  });

  it("enforces the audio cap", () => {
    const options = resolveAttachmentOptions({
      audio: { enabled: true, maxFiles: 1 },
    });

    expect(() => {
      assertAttachmentLimits([audio(), audio()], options);
    }).toThrow("At most 1 audio files can be attached");
  });
});

import { describe, expect, it } from "vitest";

import type { AttachmentOptions } from "../types";

describe("AttachmentOptions types", () => {
  it("only exposes parser options when that parser is enabled", () => {
    const enabled: AttachmentOptions = {
      documents: { enabled: true, maxPdfPages: 10 },
      images: {
        enabled: true,
        allowedMimes: ["image/png"],
        imageDetail: "high",
      },
      audio: {
        enabled: true,
        allowedMimes: ["audio/wav"],
        isLongAudioFile: true,
      },
    };

    expect(enabled.documents).toEqual({ enabled: true, maxPdfPages: 10 });
    expect(enabled.images).toEqual({
      enabled: true,
      allowedMimes: ["image/png"],
      imageDetail: "high",
    });
    expect(enabled.audio).toEqual({
      enabled: true,
      allowedMimes: ["audio/wav"],
      isLongAudioFile: true,
    });

    const disabled: AttachmentOptions = {
      // @ts-expect-error maxPdfPages is not available when documents are disabled
      documents: { enabled: false, maxPdfPages: 10 },
      // @ts-expect-error imageDetail is not available when images are disabled
      images: { enabled: false, imageDetail: "low" },
      // @ts-expect-error allowedMimes is not available when audio is disabled
      audio: { enabled: false, allowedMimes: ["audio/wav"] },
    };

    expect(disabled.documents).toEqual({ enabled: false, maxPdfPages: 10 });
    expect(disabled.images).toEqual({ enabled: false, imageDetail: "low" });
    expect(disabled.audio).toEqual({
      enabled: false,
      allowedMimes: ["audio/wav"],
    });
  });
});

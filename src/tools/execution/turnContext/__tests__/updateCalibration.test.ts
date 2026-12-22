import { describe, expect, it } from "vitest";
import { updateCalibration } from "../updateCalibration";
import { MAX_CALIBRATION } from "../utils";

describe("updateCalibration", () => {
  it("raises the factor to the observed / raw-estimate ratio", () => {
    // Raw estimate 100, provider counted 150.
    expect(updateCalibration(1, 150, 100)).toBe(1.5);
  });

  it("derives the raw estimate by removing the current factor first", () => {
    // Calibrated 300 at factor 1.5 -> raw 200; observed 400 -> ratio 2.
    expect(updateCalibration(1.5, 400, 300)).toBe(2);
  });

  it("never lowers the factor after an over-count", () => {
    // Raw 100 (150 / 1.5), observed 120 -> ratio 1.2 < 1.5.
    expect(updateCalibration(1.5, 120, 150)).toBe(1.5);
  });

  it("keeps the factor when the ratio equals it", () => {
    expect(updateCalibration(1, 100, 100)).toBe(1);
  });

  it(`caps the factor at ${String(MAX_CALIBRATION)}`, () => {
    expect(MAX_CALIBRATION).toBe(2.5);
    expect(updateCalibration(1, 1_000, 100)).toBe(2.5);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    "ignores observedPromptTokens=%s",
    (observed) => {
      expect(updateCalibration(1.3, observed, 100)).toBe(1.3);
    },
  );

  it.each([0, -1])("ignores estimatedRequestTokens=%s", (estimated) => {
    expect(updateCalibration(1.3, 500, estimated)).toBe(1.3);
  });

  it("returns the current factor when it would yield a non-positive raw estimate", () => {
    expect(updateCalibration(-1, 500, 100)).toBe(-1);
  });
});

import { MAX_CALIBRATION } from "./utils";

/**
 * Adjust the token-estimate multiplier from a provider's reported prompt usage.
 *
 * Calibration is upward-only and capped at {@link MAX_CALIBRATION}, so an
 * under-count from a conservative estimator is corrected over subsequent rounds
 * without making estimates shrink after a single over-count.
 *
 * @param current - Current calibration multiplier (1.0 when uncalibrated).
 * @param observedPromptTokens - Actual `usage.prompt_tokens` reported by the provider.
 * @param estimatedRequestTokens - Calibrated estimate used for that request.
 * @returns The updated calibration multiplier.
 */
export function updateCalibration(
  current: number,
  observedPromptTokens: number,
  estimatedRequestTokens: number,
): number {
  if (
    !Number.isFinite(observedPromptTokens) ||
    observedPromptTokens <= 0 ||
    estimatedRequestTokens <= 0
  ) {
    return current;
  }
  const rawEstimate = estimatedRequestTokens / current;
  if (rawEstimate <= 0) return current;
  const ratio = observedPromptTokens / rawEstimate;
  if (ratio <= current) return current;
  return Math.min(MAX_CALIBRATION, ratio);
}

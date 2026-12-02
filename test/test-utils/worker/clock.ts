import { envInt } from "@riavzon/utils/server";

function applyClockOffset(): number {
  const offsetMs = envInt("RUN_WORKER_CLOCK_OFFSET_MS", 0);
  if (offsetMs === 0) return 0;

  const realNow = Date.now.bind(Date);
  Date.now = (): number => realNow() + offsetMs;
  return offsetMs;
}

/**
 * The wall-clock offset applied to this worker process, in milliseconds.
 *
 * Imported first by `entry.ts` so `Date.now` is shifted before any library
 * module loads.
 */
export const CLOCK_OFFSET_MS = applyClockOffset();

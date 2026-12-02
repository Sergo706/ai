import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "kysely";
import { CLOCK_OFFSET_MS } from "./clock";
import { getDb } from "../../../src/config/config";
import {
  INSTANCE_ID,
  claimRun,
  requestAbort,
} from "../../../src/models/runLease";
import { persistChatRun } from "../../../src/models/persistChatRun";
import { TraceCollector } from "../../../src/chat/traceCollector";
import { retryRun } from "../../../src/runs/retryRun";
import { startRuns } from "../../../src/runs/boot";
import { listRuns } from "../../../src/runs/runRegistry";
import { startRunRecovery } from "../../../src/runs/runRecovery";
import {
  asNumber,
  asStartBody,
  asString,
  readJsonBody,
  sendJson,
} from "./http";
import { dispatchStreamRoute } from "./streamRoutes";
import { readJournal, startTrackedWorkflow } from "./workflow";

/** Mutable lifecycle state owned by one worker process. */
export interface WorkerState {
  running: Map<string, Promise<unknown>>;
  isSqlite: boolean;
  stopBoot?: () => void;
  stopRecovery?: () => void;
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  state: WorkerState,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = `${req.method ?? "GET"} ${url.pathname}`;

  if (await dispatchStreamRoute(route, url, req, res)) return;

  switch (route) {
    case "GET /health":
      sendJson(res, 200, {
        instanceId: INSTANCE_ID,
        pid: process.pid,
        clockOffsetMs: CLOCK_OFFSET_MS,
        nowMs: Date.now(),
      });
      return;

    case "GET /metrics":
      sendJson(res, 200, {
        localRunCount: listRuns().length,
        runningTasks: state.running.size,
      });
      return;

    case "POST /boot":
      state.stopBoot = startRuns();
      sendJson(res, 200, { ok: true });
      return;

    case "POST /unboot":
      state.stopBoot?.();
      state.stopBoot = undefined;
      sendJson(res, 200, { ok: true });
      return;

    case "POST /recovery/start":
      state.stopRecovery = startRunRecovery();
      sendJson(res, 200, { ok: true });
      return;

    case "POST /recovery/stop":
      state.stopRecovery?.();
      state.stopRecovery = undefined;
      sendJson(res, 200, { ok: true });
      return;

    case "POST /start": {
      const start = asStartBody(await readJsonBody(req));
      startTrackedWorkflow(start, state.running);
      sendJson(res, 200, { accepted: true, runId: start.runId });
      return;
    }

    case "POST /settle": {
      const runId = asString(await readJsonBody(req), "runId");
      const task = state.running.get(runId);
      if (task !== undefined) await task.catch(() => undefined);
      sendJson(res, 200, { ok: true });
      return;
    }

    case "GET /journal": {
      const runId = url.searchParams.get("runId") ?? "";
      const rows = await readJournal(runId);
      sendJson(res, 200, { rows });
      return;
    }

    case "POST /claim": {
      const claimed = await claimRun(
        asString(await readJsonBody(req), "runId"),
      );
      sendJson(res, 200, { claimed });
      return;
    }

    case "POST /ageClaim": {
      const raw = await readJsonBody(req);
      const runId = asString(raw, "runId");
      const ageMs = asNumber(raw, "ageMs");
      if (state.isSqlite) {
        const modifier = `-${(ageMs / 1_000).toFixed(3)} seconds`;
        await sql`
          update runs
          set claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${modifier})
          where id = ${runId}
        `.execute(getDb());
      } else {
        await sql`
          update runs
          set claimed_at = now() - (${ageMs}::int * interval '1 millisecond')
          where id = ${runId}
        `.execute(getDb());
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    case "POST /abort": {
      const aborted = await requestAbort(
        asString(await readJsonBody(req), "runId"),
      );
      sendJson(res, 200, { aborted });
      return;
    }

    case "POST /persistChatRun": {
      const raw = await readJsonBody(req);
      const trace = new TraceCollector();
      if (typeof raw.text === "string" && raw.text.length > 0) {
        trace.apply({ type: "chunk", text: raw.text });
      }
      await persistChatRun({
        runId: asString(raw, "runId"),
        conversationId: asNumber(raw, "conversationId"),
        trace,
        toolsUsed: [],
        status: asString(raw, "status") as "finished" | "aborted" | "failed",
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    case "POST /retry": {
      const outcome = await retryRun(
        asString(await readJsonBody(req), "runId"),
      );
      sendJson(res, 200, outcome);
      return;
    }

    case "POST /stop":
      sendJson(res, 200, { ok: true });
      setTimeout(() => {
        process.exit(0);
      }, 10).unref();
      return;

    default:
      sendJson(res, 404, { error: `Unknown route ${route}` });
  }
}

/** Build the HTTP request listener for a stress worker process. */
export function createRouteHandler(
  state: WorkerState,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void dispatch(req, res, state).catch((err: unknown) => {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };
}

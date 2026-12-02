import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "kysely";
import { CLOCK_OFFSET_MS } from "./clock";
import { getConfiguration, getDb } from "../../../src/config/config";
import {
  INSTANCE_ID,
  claimRun,
  requestAbort,
} from "../../../src/models/runLease";
import { getRunById } from "../../../src/models/runs";
import { persistChatRun } from "../../../src/models/persistChatRun";
import { TraceCollector } from "../../../src/chat/traceCollector";
import { retryRun } from "../../../src/runs/retryRun";
import { startRuns } from "../../../src/runs/boot";
import { startRunRecovery } from "../../../src/runs/runRecovery";
import { streamFromStore } from "../../../src/runs/streamFromStore";
import {
  appendEvent,
  dropStream,
  nextId,
  readPage,
} from "../../../src/runs/eventStore";
import {
  asNumber,
  asStartBody,
  asString,
  drainSse,
  readJsonBody,
  sendJson,
} from "./http";
import { readJournal, startTrackedWorkflow } from "./workflow";

/** Mutable lifecycle state owned by one worker process. */
export interface WorkerState {
  running: Map<string, Promise<unknown>>;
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

  switch (route) {
    case "GET /health":
      sendJson(res, 200, {
        instanceId: INSTANCE_ID,
        pid: process.pid,
        clockOffsetMs: CLOCK_OFFSET_MS,
        nowMs: Date.now(),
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
      await sql`
        update runs
        set claimed_at = now() - (${ageMs}::int * interval '1 millisecond')
        where id = ${runId}
      `.execute(getDb());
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
      await persistChatRun({
        runId: asString(raw, "runId"),
        conversationId: asNumber(raw, "conversationId"),
        trace: new TraceCollector(),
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

    case "POST /append": {
      const raw = await readJsonBody(req);
      const runId = asString(raw, "runId");
      const count = asNumber(raw, "count");
      const done = raw.done === true;
      let last = (raw.lastId as string | undefined) ?? nextId(undefined);
      for (let index = 0; index < count; index++) {
        last = nextId(last);
        await appendEvent(
          runId,
          last,
          done ? { type: "done" } : { type: "chunk", text: String(index) },
        );
      }
      sendJson(res, 200, { lastId: last });
      return;
    }

    case "POST /page": {
      const raw = await readJsonBody(req);
      const page = await readPage(
        asString(raw, "runId"),
        asString(raw, "afterId"),
        asNumber(raw, "count", 500),
      );
      sendJson(res, 200, {
        ids: page.ids,
        events: page.events,
        lastId: page.lastId,
        ...(page.truncated === true ? { truncated: true } : {}),
      });
      return;
    }

    case "POST /stream": {
      const raw = await readJsonBody(req);
      const runId = asString(raw, "runId");
      const since = typeof raw.since === "string" ? raw.since : undefined;
      const stream = streamFromStore({
        runId,
        since,
        log: getConfiguration().logger,
        heartbeatMs: 5_000,
        isRunAlive: async () => {
          const row = await getRunById(runId);
          return row?.status === "running";
        },
      });
      const frames = await drainSse(stream);
      sendJson(res, 200, { frames });
      return;
    }

    case "POST /dropStream": {
      await dropStream(asString(await readJsonBody(req), "runId"));
      sendJson(res, 200, { ok: true });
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

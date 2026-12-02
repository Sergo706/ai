import type { IncomingMessage, ServerResponse } from "node:http";
import { getConfiguration } from "../../../src/config/config";
import { getRunById } from "../../../src/models/runs";
import {
  getRun,
  publish,
  registerRun,
  scheduleDisposal,
} from "../../../src/runs/runRegistry";
import { streamFromRun } from "../../../src/runs/streamFromRun";
import { streamFromStore } from "../../../src/runs/streamFromStore";
import {
  appendEvent,
  dropStream,
  nextId,
  readPage,
} from "../../../src/runs/eventStore";
import {
  asNumber,
  asString,
  drainSse,
  pipeSseStream,
  readJsonBody,
  sendJson,
} from "./http";

async function isRunStillActive(runId: string): Promise<boolean> {
  const row = await getRunById(runId);
  if (row === null) return false;
  return (
    row.status === "running" ||
    (row.status === "interrupted" && row.checkpoint !== null)
  );
}

/**
 * Handle event-store and SSE routes for a stress worker.
 *
 * Returns `true` when `route` was handled, `false` to fall through.
 */
export async function dispatchStreamRoute(
  route: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  switch (route) {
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
      return true;
    }

    case "POST /local/publish": {
      const raw = await readJsonBody(req);
      const runId = asString(raw, "runId");
      const count = asNumber(raw, "count");
      const done = raw.done === true;
      const run =
        getRun(runId) ??
        registerRun({
          id: runId,
          kind: "workflow",
          status: "running",
          startedAt: Date.now(),
        });
      let firstId = run.eventIds[0] ?? "";
      for (let index = 0; index < count; index++) {
        publish(run, { type: "chunk", text: String(index) });
        if (firstId === "" && run.lastMintedId !== undefined) {
          firstId = run.lastMintedId;
        }
      }
      if (done) {
        publish(run, { type: "done" });
        run.status = "finished";
        scheduleDisposal(run);
      }
      sendJson(res, 200, {
        firstId,
        lastId: run.lastMintedId ?? "",
        survivingIds: [...run.eventIds],
      });
      return true;
    }

    case "POST /local/stream": {
      const raw = await readJsonBody(req);
      const runId = asString(raw, "runId");
      const since = typeof raw.since === "string" ? raw.since : undefined;
      const run = getRun(runId);
      if (run === undefined) {
        sendJson(res, 404, { error: `No local run ${runId}` });
        return true;
      }
      const stream = streamFromRun({
        run,
        since,
        log: getConfiguration().logger,
        heartbeatMs: 5_000,
      });
      const frames = await drainSse(stream);
      sendJson(res, 200, { frames });
      return true;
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
      return true;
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
        isRunAlive: () => isRunStillActive(runId),
      });
      const frames = await drainSse(stream);
      sendJson(res, 200, { frames });
      return true;
    }

    case "GET /sse": {
      const runId = url.searchParams.get("runId") ?? "";
      const since = url.searchParams.get("since") ?? undefined;
      const stream = streamFromStore({
        runId,
        since,
        log: getConfiguration().logger,
        heartbeatMs: 1_000,
        isRunAlive: () => isRunStillActive(runId),
      });
      await pipeSseStream(stream, req, res);
      return true;
    }

    case "POST /dropStream": {
      await dropStream(asString(await readJsonBody(req), "runId"));
      sendJson(res, 200, { ok: true });
      return true;
    }

    default:
      return false;
  }
}

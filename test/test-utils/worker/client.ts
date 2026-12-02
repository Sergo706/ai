import type {
  JournalRow,
  LocalPublishResult,
  RetryOutcome,
  StreamFrame,
  WorkerApi,
  WorkerEventPage,
  WorkerHealth,
  WorkerMetrics,
} from "./types";

export async function workerRequest<T>(
  port: number,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  search?: Record<string, string>,
): Promise<T> {
  const url = new URL(`http://127.0.0.1:${String(port)}${path}`);
  for (const [key, value] of Object.entries(search ?? {})) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${String(response.status)}: ${text}`);
  }
  return JSON.parse(text) as T;
}

/** Bind typed HTTP methods to a worker listening on `port`. */
export function createWorkerApi(port: number): WorkerApi {
  return {
    health: () => workerRequest<WorkerHealth>(port, "GET", "/health"),
    metrics: () => workerRequest<WorkerMetrics>(port, "GET", "/metrics"),
    boot: async () => {
      await workerRequest(port, "POST", "/boot");
    },
    unboot: async () => {
      await workerRequest(port, "POST", "/unboot");
    },
    startRecovery: async () => {
      await workerRequest(port, "POST", "/recovery/start");
    },
    stopRecovery: async () => {
      await workerRequest(port, "POST", "/recovery/stop");
    },
    start: async (body) => {
      await workerRequest(port, "POST", "/start", body);
    },
    settle: async (runId) => {
      await workerRequest(port, "POST", "/settle", { runId });
    },
    journal: async (runId) => {
      const result = await workerRequest<{ rows: JournalRow[] }>(
        port,
        "GET",
        "/journal",
        undefined,
        { runId },
      );
      return result.rows;
    },
    claim: async (runId) => {
      const result = await workerRequest<{ claimed: boolean }>(
        port,
        "POST",
        "/claim",
        { runId },
      );
      return result.claimed;
    },
    abort: async (runId) => {
      const result = await workerRequest<{ aborted: boolean }>(
        port,
        "POST",
        "/abort",
        { runId },
      );
      return result.aborted;
    },
    ageClaim: async (runId, ageMs) => {
      await workerRequest(port, "POST", "/ageClaim", { runId, ageMs });
    },
    append: async (runId, count, lastId, done) => {
      const result = await workerRequest<{ lastId: string }>(
        port,
        "POST",
        "/append",
        { runId, count, lastId, done },
      );
      return result.lastId;
    },
    localPublish: async (runId, count, done) => {
      return await workerRequest<LocalPublishResult>(
        port,
        "POST",
        "/local/publish",
        { runId, count, done },
      );
    },
    localStream: async (runId, since) => {
      const result = await workerRequest<{ frames: StreamFrame[] }>(
        port,
        "POST",
        "/local/stream",
        { runId, since },
      );
      return result.frames;
    },
    page: async (runId, afterId, count) => {
      return await workerRequest<WorkerEventPage>(port, "POST", "/page", {
        runId,
        afterId,
        count,
      });
    },
    stream: async (runId, since) => {
      const result = await workerRequest<{ frames: StreamFrame[] }>(
        port,
        "POST",
        "/stream",
        { runId, since },
      );
      return result.frames;
    },
    sseUrl: (runId, since) => {
      const url = new URL(`http://127.0.0.1:${String(port)}/sse`);
      url.searchParams.set("runId", runId);
      if (since !== undefined) url.searchParams.set("since", since);
      return url.toString();
    },
    dropStream: async (runId) => {
      await workerRequest(port, "POST", "/dropStream", { runId });
    },
    persistChatRun: async (body) => {
      await workerRequest(port, "POST", "/persistChatRun", body);
    },
    retry: async (runId) => {
      return await workerRequest<RetryOutcome>(port, "POST", "/retry", {
        runId,
      });
    },
  };
}

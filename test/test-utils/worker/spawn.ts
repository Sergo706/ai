import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createWorkerApi, workerRequest } from "./client";
import { buildWorkerEnv } from "./env";
import { signalGroup, waitForExit, waitForState } from "./process";
import type { Worker, WorkerOptions } from "./types";

const WORKER_ENTRY_PATH = fileURLToPath(new URL("./entry.ts", import.meta.url));

interface ReadyPayload {
  port: number;
  instanceId: string;
  pid: number;
}

/**
 * Start one replica process and wait until it is listening.
 *
 * @param options - Where the worker should point and how its lease behaves.
 * @returns A handle to the running process.
 * @throws If the worker exits or prints nothing usable within `timeoutMs`.
 */
export async function spawnWorker(
  options: WorkerOptions,
  timeoutMs = 60_000,
): Promise<Worker> {
  // `detached` puts the wrapper in its own process group so signals reach
  // `npx`, `tsx`, and the worker itself rather than only the outer wrapper.
  const child = spawn("npx", ["--yes", "tsx", WORKER_ENTRY_PATH], {
    env: buildWorkerEnv(options),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    err += chunk;
  });

  const ready = await new Promise<ReadyPayload>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Worker did not become ready within ${String(timeoutMs)}ms.\nstdout:\n${out}\nstderr:\n${err}`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    const check = (): void => {
      for (const line of out.split("\n")) {
        if (!line.includes('"ready":true')) continue;
        clearTimeout(timer);
        resolve(JSON.parse(line) as ReadyPayload);
        return;
      }
    };

    child.stdout.on("data", check);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Worker exited before it was ready (code ${String(code)}, signal ${String(signal)}).\nstdout:\n${out}\nstderr:\n${err}`,
        ),
      );
    });
  });

  const exited = waitForExit(child);
  const { port, instanceId, pid } = ready;

  return {
    port,
    instanceId,
    pid,
    child,
    stdout: () => out,
    stderr: () => err,
    ...createWorkerApi(port),
    kill: async () => {
      signalGroup(child, "SIGKILL");
      await exited;
    },
    killNow: () => {
      signalGroup(child, "SIGKILL");
    },
    pause: async () => {
      signalGroup(child, "SIGSTOP");
      await waitForState(pid, "T");
    },
    resume: async () => {
      signalGroup(child, "SIGCONT");
      await waitForState(pid, "S");
    },
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        await workerRequest(port, "POST", "/stop");
      } catch {
        // The process may already be stopped or dead; group kill below cleans up.
      }
      signalGroup(child, "SIGKILL");
      await exited;
    },
  };
}

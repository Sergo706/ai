import { readFile } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";

/**
 * Send `signal` to a worker's whole process group.
 *
 * The worker is spawned detached, so `-pid` addresses the group: the `npx`
 * wrapper, `tsx`, and the worker that actually holds the sockets. A group kill
 * is also what keeps a `SIGSTOP`ped worker from surviving teardown.
 */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone, which is success for every caller here.
  }
}

/**
 * Block until `pid` reports `state` in `/proc/<pid>/stat`.
 *
 * Used after `SIGSTOP`/`SIGCONT` so the test never asserts against a process
 * that has merely been *sent* the signal. Returns silently on a platform
 * without `/proc`.
 */
export async function waitForState(
  pid: number | undefined,
  state: "T" | "S",
): Promise<void> {
  if (pid === undefined) return;
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      const raw = await readFile(`/proc/${String(pid)}/stat`, "utf8");
      // The state field follows the parenthesised comm, which may contain spaces.
      const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === state) return;
    } catch {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

/** Resolve once `child` has exited or immediately if it already did. */
export function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.on("exit", () => {
      resolve();
    });
  });
}

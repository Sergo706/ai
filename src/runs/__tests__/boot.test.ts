import { beforeEach, describe, expect, it, vi } from "vitest";
import { sleep } from "~~/test/test-utils/async";
import { libLog, libLogger, resetLibLogger } from "~~/test/test-utils/logger";

const h = vi.hoisted(() => ({
  markStaleRunsInterrupted: vi.fn<() => Promise<number>>(),
  startRunRecovery: vi.fn<() => () => void>(),
  listRunResumers: vi.fn<() => { kind: string }[]>(() => []),
}));

vi.mock("../../config/config.js", () => ({
  getConfiguration: () => ({ logger: libLogger }),
}));

vi.mock("../../models/runLease.js", () => ({
  INSTANCE_ID: "boot-test:1:0",
  markStaleRunsInterrupted: h.markStaleRunsInterrupted,
}));

vi.mock("../resumerRegistry.js", () => ({
  listRunResumers: h.listRunResumers,
}));

vi.mock("../runRecovery.js", () => ({
  startRunRecovery: h.startRunRecovery,
}));

import { startRuns } from "../boot.js";

beforeEach(() => {
  resetLibLogger();
  h.markStaleRunsInterrupted.mockReset();
  h.startRunRecovery.mockReset();
  h.listRunResumers.mockReset();
  h.listRunResumers.mockReturnValue([]);
});

describe("startRuns", () => {
  it("never starts recovery when stop() is called before reconciliation settles", async () => {
    let resolveReconcile!: (count: number) => void;
    h.markStaleRunsInterrupted.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolveReconcile = resolve;
        }),
    );
    const stopRecovery = vi.fn();
    h.startRunRecovery.mockReturnValue(stopRecovery);

    const stop = startRuns();

    // Stop immediately while markStaleRunsInterrupted() is still pending.
    stop();
    resolveReconcile(2);
    await sleep(10);

    expect(h.startRunRecovery).not.toHaveBeenCalled();
    expect(stopRecovery).not.toHaveBeenCalled();
    expect(libLog.warn).toHaveBeenCalledWith(
      { count: 2, instance: "boot-test:1:0" },
      "[runs] Marked abandoned runs as interrupted",
    );
  });

  it("stops the recovery sweeper when stop() is called after reconciliation finishes", async () => {
    h.markStaleRunsInterrupted.mockResolvedValue(0);
    h.listRunResumers.mockReturnValue([{ kind: "workflow" }, { kind: "chat" }]);
    const stopRecovery = vi.fn();
    h.startRunRecovery.mockReturnValue(stopRecovery);

    const stop = startRuns();
    await sleep(10);

    expect(libLog.warn).not.toHaveBeenCalled();
    expect(libLog.info).toHaveBeenCalledWith(
      { instance: "boot-test:1:0", resumers: ["workflow", "chat"] },
      "[runs] Recovery sweeper started",
    );
    expect(h.startRunRecovery).toHaveBeenCalledTimes(1);
    expect(stopRecovery).not.toHaveBeenCalled();

    stop();
    expect(stopRecovery).toHaveBeenCalledTimes(1);
  });

  it("logs reconciliation errors and still starts recovery when not stopped", async () => {
    const failure = new Error("db unreachable");
    h.markStaleRunsInterrupted.mockRejectedValue(failure);
    const stopRecovery = vi.fn();
    h.startRunRecovery.mockReturnValue(stopRecovery);

    const stop = startRuns();
    await sleep(10);

    expect(libLog.error).toHaveBeenCalledWith(
      { err: failure },
      "[runs] Could not reconcile interrupted runs",
    );
    expect(h.startRunRecovery).toHaveBeenCalledTimes(1);

    stop();
    expect(stopRecovery).toHaveBeenCalledTimes(1);
  });
});

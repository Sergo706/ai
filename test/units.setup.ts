import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach } from "vitest";
import { configuration, getDb } from "../src/config/config";
import { libLogger, resetLibLogger } from "./test-utils/logger";
import { offlineClient } from "./test-utils/streamLlm";

process.env.NODE_ENV = "test";

const tempDir = mkdtempSync(join(tmpdir(), "ai-units-"));

await configuration({
  db: join(tempDir, "units.db"),
  redis: "memory",
  openAiConfig: offlineClient(),
  embeddingConfig: {
    client: offlineClient(),
    dimensions: 8,
    matchingModel: "test-matching",
    retrievalModel: "test-retrieval",
  },
  logger: libLogger,
});

beforeEach(() => {
  resetLibLogger();
});

/**
 * Close the SQLite handle at the end of each test file.
 *
 * `better-sqlite3` keeps a native handle open for the life of the Kysely
 * instance, and a handle held after the last test makes the worker wait out the
 * full teardown timeout before it is killed — the process looks hung even
 * though every test has finished. Vitest runs this file once per test file, so
 * each file gets its own database and cleans it up.
 */
afterAll(async () => {
  await getDb().destroy();
  rmSync(tempDir, { recursive: true, force: true });
});

import { afterEach, describe, expect, it } from "vitest";
import { fromJson } from "~~/src/db";

import { loadConfig, type LoadedConfig } from "~~/test/test-utils/config.js";

describe("config fixture", () => {
  let env: LoadedConfig | undefined;

  afterEach(async () => {
    await env?.cleanup();
    env = undefined;
  });

  it("boots sqlite and reports it as a non-pg dialect", async () => {
    env = await loadConfig({ dialect: "sqlite" });

    expect(env.dialect).toBe("sqlite");
    expect(env.sqlitePath).toMatch(/test\.db$/);
    expect(env.pool).toBeUndefined();
    expect(env.mod.getConfiguration().db).toBe(env.sqlitePath);
  });

  it("creates the schema so queries run", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const db = env.mod.getDb();

    const inserted = await db
      .insertInto("documents")
      .values({ raw_content: "hello", content_hash: "h1", title: "t" })
      .returning("id")
      .executeTakeFirstOrThrow();

    expect(inserted.id).toBe(1);
  });

  it("creates the documents source and metadata columns", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const db = env.mod.getDb();

    await db
      .insertInto("documents")
      .values({
        raw_content: "body",
        content_hash: "h2",
        title: "t",
        source: "scraped",
        partial_meta_data: JSON.stringify({ url: "https://acme.test" }),
      })
      .execute();

    const row = await db
      .selectFrom("documents")
      .select(["source", "partial_meta_data"])
      .executeTakeFirstOrThrow();

    expect(row.source).toBe("scraped");
    expect(fromJson(row.partial_meta_data)).toEqual({
      url: "https://acme.test",
    });
  });

  it("runs its migrations twice without changing an existing schema", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const db = env.mod.getDb();

    await db
      .insertInto("documents")
      .values({
        raw_content: "survives a reboot",
        content_hash: "h3",
        title: "kept",
        source: "uploaded",
      })
      .execute();

    const secondBoot = await loadConfig({
      dialect: "sqlite",
      overrides: { db: env.sqlitePath },
    });

    try {
      const row = await secondBoot.mod
        .getDb()
        .selectFrom("documents")
        .select(["title", "source"])
        .executeTakeFirstOrThrow();

      expect(row).toEqual({ title: "kept", source: "uploaded" });
    } finally {
      await secondBoot.cleanup();
    }
  });
});

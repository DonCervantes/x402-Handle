import { afterEach, describe, expect, test } from "bun:test";
import {
  createInMemoryReplayStore,
  createPostgresReplayStore,
  type PostgresReplayClient,
} from "../src/replay-store";

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

afterEach(() => {
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
});

describe("createInMemoryReplayStore", () => {
  test("grants the first consume and rejects every replay", async () => {
    const store = createInMemoryReplayStore();
    expect(await store.consume("tx-a")).toBe(true);
    expect(await store.consume("tx-a")).toBe(false);
    expect(await store.consume("tx-a")).toBe(false);
    expect(await store.consume("tx-b")).toBe(true);
  });

  test("consume is atomic under 20-way parallel races", async () => {
    const store = createInMemoryReplayStore();
    const results = await Promise.all(Array.from({ length: 20 }, () => store.consume("tx-race")));
    expect(results.filter((won) => won)).toHaveLength(1);
  });

  test("release lets a verification failure be retried later", async () => {
    const store = createInMemoryReplayStore();
    expect(await store.consume("tx-retry")).toBe(true);
    await store.release("tx-retry");
    expect(await store.consume("tx-retry")).toBe(true);
  });

  test("refuses to start when NODE_ENV=production", () => {
    process.env.NODE_ENV = "production";
    expect(() => createInMemoryReplayStore()).toThrow(/production/);
  });

  test("explicit nodeEnv option drives the production guard", () => {
    expect(() => createInMemoryReplayStore({ nodeEnv: "production" })).toThrow(/production/);
    expect(() => createInMemoryReplayStore({ nodeEnv: "development" })).not.toThrow();
  });
});

interface RecordedQuery {
  query: string;
  params: unknown[];
}

/**
 * Emulates Postgres unique-constraint semantics for the replay table:
 * an INSERT ... ON CONFLICT (tx_hash) DO NOTHING RETURNING tx_hash yields a
 * row only the first time the hash is inserted; the DELETE removes it.
 */
function createRecordingPostgresClient(): PostgresReplayClient & {
  recorded: RecordedQuery[];
} {
  const recorded: RecordedQuery[] = [];
  const inserted = new Set<string>();

  return {
    recorded,
    async query(query: string, params: unknown[] = []) {
      recorded.push({ query, params });
      if (/^CREATE TABLE IF NOT EXISTS/i.test(query)) return [];
      if (/^INSERT INTO \S+ \(tx_hash\)/.test(query)) {
        const txHash = String(params[0]);
        if (inserted.has(txHash)) return [];
        inserted.add(txHash);
        return [{ tx_hash: txHash }];
      }
      if (/^DELETE FROM \S+ WHERE tx_hash = \$1$/.test(query)) {
        inserted.delete(String(params[0]));
        return [];
      }
      throw new Error(`Unexpected query: ${query}`);
    },
  };
}

describe("createPostgresReplayStore", () => {
  test("creates the durable, TTL-free table before serving", async () => {
    const client = createRecordingPostgresClient();
    await createPostgresReplayStore({ client });
    const create = client.recorded[0];
    expect(create.query).toContain("CREATE TABLE IF NOT EXISTS x402_replayed_tx_hashes");
    expect(create.query).toContain("tx_hash     text PRIMARY KEY");
    expect(create.query).not.toMatch(/ttl|expire|delete_at|cleanup/i);
  });

  test("consume issues one atomic ON CONFLICT DO NOTHING insert", async () => {
    const client = createRecordingPostgresClient();
    const store = await createPostgresReplayStore({ client });

    expect(await store.consume("tx-pg-1")).toBe(true);
    expect(await store.consume("tx-pg-1")).toBe(false);

    const consumeQueries = client.recorded.filter(({ query }) => query.startsWith("INSERT"));
    expect(consumeQueries).toHaveLength(2);
    for (const { query, params } of consumeQueries) {
      expect(query).toContain("ON CONFLICT (tx_hash) DO NOTHING");
      expect(query).toContain("RETURNING tx_hash");
      expect(params).toEqual(["tx-pg-1"]);
    }
  });

  test("release deletes the reservation so the hash can be retried", async () => {
    const client = createRecordingPostgresClient();
    const store = await createPostgresReplayStore({ client });

    expect(await store.consume("tx-pg-rel")).toBe(true);
    await store.release("tx-pg-rel");
    expect(await store.consume("tx-pg-rel")).toBe(true);

    const deleteQueries = client.recorded.filter(({ query }) => query.startsWith("DELETE"));
    expect(deleteQueries).toHaveLength(1);
    expect(deleteQueries[0].params).toEqual(["tx-pg-rel"]);
  });

  test("consume is atomic under 20-way parallel races", async () => {
    const client = createRecordingPostgresClient();
    const store = await createPostgresReplayStore({ client });

    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.consume("tx-pg-race")),
    );
    expect(results.filter((won) => won)).toHaveLength(1);
  });

  test("rejects non-identifier table names", async () => {
    const client = createRecordingPostgresClient();
    expect(
      createPostgresReplayStore({ client, tableName: "x402; DROP TABLE users" }),
    ).rejects.toThrow(/Invalid replay store table name/);
  });
});

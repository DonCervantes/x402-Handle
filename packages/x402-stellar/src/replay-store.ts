// code/x402-stellar-middleware/src/replay-store.ts
//
// Durable, atomic replay protection for x402-Stellar payments.
//
// A consumed Stellar tx hash must never buy the resource twice — not after a
// restart, not after any TTL, and not when two requests carrying the same
// hash race each other across an await boundary (e.g. the Horizon call).
//
// Contract:
//   consume(txHash) — atomically reserves the hash and resolves to `true`
//     only for the single caller that won the reservation. Every other
//     caller (now, after a restart, or from another instance) gets `false`.
//   release(txHash) — undoes a reservation after a verification failure so
//     the client can retry the same payment later.
//
// There is deliberately no TTL and no expiry: a spent payment stays spent.
//
// Implementations:
//   - createInMemoryReplayStore(): tests and local dev only. It refuses to
//     be created when NODE_ENV=production so a non-durable store can never
//     silently protect a production deployment.
//   - createPostgresReplayStore(): durable store backed by
//     INSERT ... ON CONFLICT (tx_hash) DO NOTHING — the reservation is a
//     single atomic statement, safe across processes and restarts.

import { SQL } from "bun";

export interface ReplayStore {
  /**
   * Atomically reserve a tx hash. Resolves to `true` only for the caller
   * that took the reservation; `false` means the hash was already consumed
   * (a replay) and the request must be rejected.
   */
  consume(txHash: string): Promise<boolean>;
  /**
   * Release a reservation taken by `consume` when the on-chain verification
   * failed. The payment was not consumed, so the hash may be retried.
   */
  release(txHash: string): Promise<void>;
}

/**
 * Minimal Postgres access surface. Mirrors the query client contract used by
 * the BFF analytics sources so apps can share a pool/connection if they have
 * one, and so tests can supply a deterministic fake.
 */
export interface PostgresReplayClient {
  query(query: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

const DEFAULT_TABLE = "x402_replayed_tx_hashes";

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertTableIdentifier(table: string): void {
  if (!IDENTIFIER_PATTERN.test(table)) {
    throw new Error(`Invalid replay store table name: ${table}`);
  }
}

export function isProductionEnv(nodeEnv: string | undefined): boolean {
  return nodeEnv?.trim() === "production";
}

/**
 * In-memory replay store. Tests and local development only.
 *
 * `consume` is atomic because the check-and-set happens synchronously with
 * no await in between, and JavaScript runs the middleware handlers on a
 * single event loop. It is NOT durable: a restart or a second instance
 * loses the reservations. It refuses to start under NODE_ENV=production.
 */
export function createInMemoryReplayStore(opts: { nodeEnv?: string } = {}): ReplayStore {
  const nodeEnv = opts.nodeEnv ?? process.env.NODE_ENV;
  if (isProductionEnv(nodeEnv)) {
    throw new Error(
      "The in-memory x402 replay store is not durable and must not run in production. " +
        "Configure a Postgres replay store (X402_REPLAY_DATABASE_URL or DATABASE_URL) instead.",
    );
  }

  const consumed = new Set<string>();

  return {
    async consume(txHash: string): Promise<boolean> {
      if (consumed.has(txHash)) return false;
      consumed.add(txHash);
      return true;
    },
    async release(txHash: string): Promise<void> {
      consumed.delete(txHash);
    },
  };
}

/**
 * Creates a Bun-native Postgres client for the replay store. Connections are
 * lazy; nothing dials the database at import time.
 */
export function createBunPostgresReplayClient(url: string): PostgresReplayClient {
  let connection: SQL | undefined;

  const client = (): SQL => {
    if (!connection) {
      connection = new SQL(url);
    }
    return connection;
  };

  return {
    async query(query: string, params: unknown[] = []) {
      const rows = (await client().unsafe(query, params)) as unknown;
      return (Array.isArray(rows) ? rows : []) as Record<string, unknown>[];
    },
  };
}

export interface PostgresReplayStoreOpts {
  client: PostgresReplayClient;
  /** Table used for reservations. Defaults to `x402_replayed_tx_hashes`. */
  tableName?: string;
}

/**
 * Durable Postgres replay store.
 *
 * Reservation is a single atomic statement:
 *   INSERT INTO <table> (tx_hash) VALUES ($1)
 *     ON CONFLICT (tx_hash) DO NOTHING
 *     RETURNING tx_hash
 * A row comes back only for the winner of the race; every replay (from any
 * process, at any time after the insert committed) sees the conflict and
 * gets an empty result. There is no TTL and nothing ever expires.
 */
export async function createPostgresReplayStore(
  opts: PostgresReplayStoreOpts,
): Promise<ReplayStore> {
  const table = opts.tableName ?? DEFAULT_TABLE;
  assertTableIdentifier(table);

  await opts.client.query(
    `CREATE TABLE IF NOT EXISTS ${table} (
       tx_hash     text PRIMARY KEY,
       consumed_at timestamptz NOT NULL DEFAULT now()
     )`,
  );

  return {
    async consume(txHash: string): Promise<boolean> {
      const rows = await opts.client.query(
        `INSERT INTO ${table} (tx_hash)
           VALUES ($1)
           ON CONFLICT (tx_hash) DO NOTHING
           RETURNING tx_hash`,
        [txHash],
      );
      return rows.length > 0;
    },
    async release(txHash: string): Promise<void> {
      await opts.client.query(`DELETE FROM ${table} WHERE tx_hash = $1`, [txHash]);
    },
  };
}

export interface ReplayStoreEnv {
  NODE_ENV?: string;
  X402_REPLAY_DATABASE_URL?: string;
  DATABASE_URL?: string;
}

export function resolveReplayDatabaseUrl(env: ReplayStoreEnv): string | undefined {
  const explicit = env.X402_REPLAY_DATABASE_URL?.trim();
  if (explicit) return explicit;
  const databaseUrl = env.DATABASE_URL?.trim();
  return databaseUrl && /^postgres(?:ql)?:\/\//i.test(databaseUrl) ? databaseUrl : undefined;
}

/**
 * Resolve the replay store for a deployment:
 *   - a Postgres URL (X402_REPLAY_DATABASE_URL, or a postgres:// DATABASE_URL)
 *     yields the durable Postgres store;
 *   - anything else yields the in-memory store, which throws under
 *     NODE_ENV=production so misconfigured production startup fails fast.
 */
export async function resolveReplayStore(env: ReplayStoreEnv): Promise<ReplayStore> {
  const databaseUrl = resolveReplayDatabaseUrl(env);
  if (databaseUrl) {
    return createPostgresReplayStore({ client: createBunPostgresReplayClient(databaseUrl) });
  }
  return createInMemoryReplayStore({ nodeEnv: env.NODE_ENV });
}

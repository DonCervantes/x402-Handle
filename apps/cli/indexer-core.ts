/**
 * Pure pagination + event dispatch logic for the Soroban registry indexer.
 * Storage and DB side effects are injected so this can be tested offline.
 */

export type RawProvider = {
  id: bigint;
  owner: string;
  name: string;
  endpoint: string;
  price_stroops: bigint;
  payment_token: string;
  category: string;
  created_at: bigint;
  updated_at: bigint;
  active: boolean;
};

export type RawPaymentLog = {
  id: bigint;
  provider_id: bigint;
  payer: string;
  amount: bigint;
  tx_hash: Uint8Array;
  timestamp: bigint;
};

export type IndexerEvent = {
  ledger: number;
  timestamp: string;
  topics: unknown[];
  value: unknown;
};

export type IndexerEventPage = {
  events: IndexerEvent[];
  cursor?: string;
  latestLedger?: number;
};

export type IndexerStore = {
  getLastLedger(): Promise<number | null>;
  setLastLedger(ledger: number): Promise<void>;
  getLatestLedger(): Promise<number>;
  getEvents(opts: {
    contractId: string;
    fromLedger: number;
    limit: number;
    cursor?: string;
  }): Promise<IndexerEventPage>;
};

export type IndexerHandlers = {
  onProvider(provider: RawProvider, ledgerClosedAt: string): Promise<void>;
  onProviderActive(providerId: bigint, active: boolean, ledgerClosedAt: string): Promise<void>;
  onPayment(log: RawPaymentLog, ledger: number): Promise<void>;
};

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string") return BigInt(value);
  throw new Error(`Invalid provider id in contract event: ${String(value)}`);
}

export async function applyIndexerEvent(
  ev: IndexerEvent,
  handlers: IndexerHandlers,
): Promise<"provider" | "payment" | null> {
  const kind = ev.topics?.[1];
  if (kind === "prov_reg" || kind === "prov_upd") {
    await handlers.onProvider(ev.value as RawProvider, ev.timestamp);
    return "provider";
  }
  if (kind === "prov_off" || kind === "prov_on") {
    await handlers.onProviderActive(toBigInt(ev.topics?.[2]), kind === "prov_on", ev.timestamp);
    return "provider";
  }
  if (kind === "pay_log") {
    await handlers.onPayment(ev.value as RawPaymentLog, ev.ledger);
    return "payment";
  }
  return null;
}

export async function syncEvents(
  store: IndexerStore,
  handlers: IndexerHandlers,
  opts: {
    contractId: string;
    limit?: number;
    lookbackLedgers?: number;
  },
): Promise<{ ledger: number; providers: number; payments: number }> {
  const limit = opts.limit ?? 1000;
  const lookbackLedgers = opts.lookbackLedgers ?? 6000;

  const stored = await store.getLastLedger();
  const fromLedger = stored ?? Math.max((await store.getLatestLedger()) - lookbackLedgers, 1);

  let persistedCursor = fromLedger;
  let maxLedger = fromLedger - 1;
  let latestLedger = 0;
  let rpcCursor: string | undefined;
  let providerCount = 0;
  let paymentCount = 0;

  for (;;) {
    const page = await store.getEvents({
      contractId: opts.contractId,
      fromLedger,
      limit,
      ...(rpcCursor ? { cursor: rpcCursor } : {}),
    });
    if (typeof page.latestLedger === "number") {
      latestLedger = Math.max(latestLedger, page.latestLedger);
    }

    for (const ev of page.events) {
      if (ev.ledger > maxLedger) maxLedger = ev.ledger;
      const applied = await applyIndexerEvent(ev, handlers);
      if (applied === "provider") providerCount++;
      if (applied === "payment") paymentCount++;
    }

    if (page.cursor && page.events.length >= limit) {
      // Keep the ledger cursor on the last seen ledger while pages remain so
      // a crash replays that ledger (upserts are idempotent) rather than
      // skipping events still queued on the next page.
      const cursor = Math.max(persistedCursor, maxLedger, fromLedger);
      await store.setLastLedger(cursor);
      persistedCursor = cursor;
      rpcCursor = page.cursor;
      continue;
    }

    if (page.latestLedger === undefined) {
      latestLedger = Math.max(latestLedger, await store.getLatestLedger());
    }
    const nextCursor = Math.max(persistedCursor, maxLedger + 1, latestLedger + 1);
    await store.setLastLedger(nextCursor);
    return { ledger: nextCursor, providers: providerCount, payments: paymentCount };
  }
}

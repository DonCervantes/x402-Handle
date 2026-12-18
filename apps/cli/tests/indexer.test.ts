import { describe, expect, test } from "bun:test";
import {
  applyIndexerEvent,
  syncEvents,
  type IndexerEvent,
  type IndexerEventPage,
  type IndexerHandlers,
  type IndexerStore,
  type RawPaymentLog,
  type RawProvider,
} from "../indexer-core";

function makeProviderEvent(id: bigint, ledger: number): IndexerEvent {
  const provider: RawProvider = {
    id,
    owner: "GOWNER",
    name: `Provider ${id}`,
    endpoint: `https://provider-${id}.example`,
    price_stroops: 10_000_000n,
    payment_token: "GTOKEN",
    category: "data",
    created_at: 1_700_000_000n,
    updated_at: 1_700_000_000n,
    active: true,
  };
  return {
    ledger,
    timestamp: "2026-01-01T00:00:00Z",
    topics: ["registry", "prov_reg", id],
    value: provider,
  };
}

function makePaymentEvent(txByte: number, providerId: bigint, ledger: number): IndexerEvent {
  const log: RawPaymentLog = {
    id: BigInt(txByte),
    provider_id: providerId,
    payer: "GPAYER",
    amount: 5_000_000n,
    tx_hash: new Uint8Array(32).fill(txByte),
    timestamp: 1_700_000_000n,
  };
  return {
    ledger,
    timestamp: "2026-01-01T00:00:00Z",
    topics: ["registry", "pay_log", providerId],
    value: log,
  };
}

function makeToggleEvent(
  kind: "prov_off" | "prov_on",
  providerId: bigint,
  ledger: number,
): IndexerEvent {
  return {
    ledger,
    timestamp: "2026-01-01T00:00:00Z",
    topics: ["registry", kind, providerId],
    value: null,
  };
}

function createMemoryHandlers() {
  const providers = new Map<bigint, RawProvider>();
  const payments = new Set<string>();
  const handlers: IndexerHandlers = {
    async onProvider(provider) {
      providers.set(provider.id, { ...provider });
    },
    async onProviderActive(providerId, active) {
      const provider = providers.get(providerId);
      if (provider) provider.active = active;
    },
    async onPayment(log) {
      payments.add(Buffer.from(log.tx_hash).toString("hex"));
    },
  };
  return { providers, payments, handlers };
}

describe("indexer pagination and provider state", () => {
  test("pages until caught up, persists cursor after each page, and is idempotent on rerun", async () => {
    let cursor: number | null = 100;
    const cursorWrites: number[] = [];
    const requests: Array<{ fromLedger: number; cursor?: string }> = [];
    let phase: "first" | "rerun" = "first";
    const limit = 2;

    const pages: Record<string, IndexerEventPage> = {
      first: {
        events: [makeProviderEvent(1n, 100), makePaymentEvent(1, 1n, 101)],
        cursor: "cursor-2",
        latestLedger: 105,
      },
      "cursor-2": {
        events: [makeToggleEvent("prov_off", 1n, 102), makeToggleEvent("prov_on", 1n, 102)],
        cursor: "cursor-3",
        latestLedger: 105,
      },
      "cursor-3": {
        events: [
          makeToggleEvent("prov_off", 1n, 103),
          makeToggleEvent("prov_on", 1n, 103),
          makePaymentEvent(1, 1n, 104), // duplicate payment event
          makePaymentEvent(2, 1n, 104),
        ],
        cursor: "cursor-done",
        latestLedger: 105,
      },
      "cursor-done": {
        events: [],
        cursor: "cursor-done",
        latestLedger: 105,
      },
      rerun: {
        events: [],
        cursor: "cursor-done",
        latestLedger: 105,
      },
    };

    const store: IndexerStore = {
      async getLastLedger() {
        return cursor;
      },
      async setLastLedger(ledger) {
        cursor = ledger;
        cursorWrites.push(ledger);
      },
      async getLatestLedger() {
        return 105;
      },
      async getEvents(opts) {
        requests.push({
          fromLedger: opts.fromLedger,
          cursor: opts.cursor,
        });
        if (phase === "rerun") return pages.rerun;
        return pages[opts.cursor ?? "first"];
      },
    };
    const { providers, payments, handlers } = createMemoryHandlers();

    const firstRun = await syncEvents(store, handlers, {
      contractId: "C123",
      limit,
    });

    expect(requests).toEqual([
      { fromLedger: 100, cursor: undefined },
      { fromLedger: 100, cursor: "cursor-2" },
      { fromLedger: 100, cursor: "cursor-3" },
      { fromLedger: 100, cursor: "cursor-done" },
    ]);
    expect(cursorWrites).toEqual([101, 102, 104, 106]);
    expect(firstRun).toEqual({ ledger: 106, providers: 5, payments: 3 });
    expect(providers.get(1n)?.active).toBe(true);
    expect(payments.size).toBe(2);

    phase = "rerun";
    requests.length = 0;
    cursorWrites.length = 0;
    const secondRun = await syncEvents(store, handlers, {
      contractId: "C123",
      limit,
    });

    expect(requests).toEqual([{ fromLedger: 106, cursor: undefined }]);
    expect(cursorWrites).toEqual([106]);
    expect(secondRun).toEqual({ ledger: 106, providers: 0, payments: 0 });
    expect(providers.get(1n)?.active).toBe(true);
    expect(payments.size).toBe(2);
  });

  test("prov_off hides the provider from the catalog and prov_on restores it", async () => {
    const { providers, handlers } = createMemoryHandlers();
    const visible = () =>
      [...providers.values()].filter((provider) => provider.active).map((p) => p.id);

    await applyIndexerEvent(makeProviderEvent(7n, 10), handlers);
    expect(visible()).toEqual([7n]);

    await applyIndexerEvent(makeToggleEvent("prov_off", 7n, 11), handlers);
    expect(providers.get(7n)?.active).toBe(false);
    expect(visible()).toEqual([]);

    await applyIndexerEvent(makeToggleEvent("prov_on", 7n, 12), handlers);
    expect(providers.get(7n)?.active).toBe(true);
    expect(visible()).toEqual([7n]);
  });

  test("first run starts from latest ledger minus lookback when no cursor is stored", async () => {
    const cursorWrites: number[] = [];
    let startedAt: number | undefined;
    const store: IndexerStore = {
      async getLastLedger() {
        return null;
      },
      async setLastLedger(ledger) {
        cursorWrites.push(ledger);
      },
      async getLatestLedger() {
        return 500;
      },
      async getEvents(opts) {
        startedAt = opts.fromLedger;
        return { events: [], latestLedger: 500 };
      },
    };
    const { handlers } = createMemoryHandlers();

    await syncEvents(store, handlers, {
      contractId: "C123",
      lookbackLedgers: 50,
    });

    expect(startedAt).toBe(450);
    expect(cursorWrites).toEqual([501]);
  });
});

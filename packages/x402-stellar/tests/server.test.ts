// packages/x402-stellar/tests/server.test.ts
//
// Unit tests for server.ts — fix #187
// Covers: challenge issuance + storage, expiry enforcement,
//         memo-only lookup, resource mismatch, replay protection.
//
// Horizon calls are mocked so no network is required.

import { describe, expect, test, beforeEach } from "bun:test";
import { Hono } from "hono";
import { x402Stellar } from "../src/server";
import { createChallengeStore } from "../src/challenge-store";
import { createReplayCache } from "../src/replay-cache";

// ─── constants ───────────────────────────────────────────────────────────────

const DEST = "GDEST111111111111111111111111111111111111111111111111111111";
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const PAYER = "GPAYER11111111111111111111111111111111111111111111111111111";
const TX_HASH = "deadbeef01";

const BASE_OPTS = {
  destination: DEST,
  amountUsdc: "0.005",
  network: "testnet" as const,
};

// ─── Horizon mock helpers ─────────────────────────────────────────────────────

function mockHorizonOk(memo: string) {
  const { Horizon } = require("@stellar/stellar-sdk");
  const original = Horizon.Server;
  Horizon.Server = function () {
    return {
      transactions: () => ({
        transaction: () => ({
          call: async () => ({
            successful: true,
            memo_type: "text",
            memo,
            source_account: PAYER,
          }),
        }),
      }),
      operations: () => ({
        forTransaction: () => ({
          call: async () => ({
            records: [
              {
                id: "op1",
                type: "payment",
                from: PAYER,
                to: DEST,
                asset_type: "credit_alphanum4",
                asset_code: "USDC",
                asset_issuer: ISSUER,
                amount: "0.0050000",
              },
            ],
          }),
        }),
      }),
    };
  };
  return () => { Horizon.Server = original; };
}

function mockHorizonFail(reason: string) {
  const { Horizon } = require("@stellar/stellar-sdk");
  const original = Horizon.Server;
  Horizon.Server = function () {
    return {
      transactions: () => ({
        transaction: () => ({
          call: async () => { throw { response: { status: 404 } }; },
        }),
      }),
      operations: () => ({
        forTransaction: () => ({ call: async () => ({ records: [] }) }),
      }),
    };
  };
  return () => { Horizon.Server = original; };
}

// ─── App factory ─────────────────────────────────────────────────────────────

function makeApp(opts: Partial<typeof BASE_OPTS> = {}) {
  const challengeStore = createChallengeStore();
  const replayCache = createReplayCache();
  const app = new Hono();
  app.use(
    "/api/data",
    x402Stellar({ ...BASE_OPTS, ...opts, challengeStore, replayCache }),
  );
  app.get("/api/data", (c) => c.json({ secret: "42" }));
  return { app, challengeStore, replayCache };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Challenge issuance
// ─────────────────────────────────────────────────────────────────────────────

describe("challenge issuance", () => {
  test("returns 402 with challenge JSON when no X-PAYMENT header", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/data");
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.memo).toMatch(/^fl-[0-9a-f]{10}$/);
    expect(body.expires_at).toBeTruthy();
    expect(body.destination).toBe(DEST);
  });

  test("stores the challenge in the store", async () => {
    const { app, challengeStore } = makeApp();
    const res = await app.request("/api/data");
    const body = await res.json();
    const stored = challengeStore.get(body.memo);
    expect(stored).toBeDefined();
    expect(stored!.memo).toBe(body.memo);
    expect(stored!.resource).toBe("/api/data");
    expect(stored!.consumed).toBe(false);
  });

  test("sets X-PAYMENT-MEMO header", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/data");
    const body = await res.json();
    expect(res.headers.get("X-PAYMENT-MEMO")).toBe(body.memo);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Happy path: valid payment
// ─────────────────────────────────────────────────────────────────────────────

describe("valid payment", () => {
  test("passes through to the handler on valid payment", async () => {
    const { app, challengeStore } = makeApp();

    // Issue a challenge first to get a memo into the store.
    const issueRes = await app.request("/api/data");
    const { memo } = await issueRes.json();

    const restore = mockHorizonOk(memo);
    try {
      const res = await app.request("/api/data", {
        headers: { "X-PAYMENT": `${TX_HASH};memo=${memo}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.secret).toBe("42");
    } finally { restore(); }
  });

  test("marks the challenge as consumed after a valid payment", async () => {
    const { app, challengeStore } = makeApp();

    const issueRes = await app.request("/api/data");
    const { memo } = await issueRes.json();

    const restore = mockHorizonOk(memo);
    try {
      await app.request("/api/data", {
        headers: { "X-PAYMENT": `${TX_HASH};memo=${memo}` },
      });
      const stored = challengeStore.get(memo);
      expect(stored?.consumed).toBe(true);
    } finally { restore(); }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Unknown memo
// ─────────────────────────────────────────────────────────────────────────────

describe("unknown memo", () => {
  test("rejects a memo that was never issued", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/data", {
      headers: { "X-PAYMENT": `${TX_HASH};memo=fl-notknown01` },
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("challenge_expired");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Expired memo
// ─────────────────────────────────────────────────────────────────────────────

describe("expired memo", () => {
  test("rejects a challenge whose expires_at is in the past", async () => {
    const { app, challengeStore } = makeApp();

    // Manually insert an already-expired challenge.
    const memo = "fl-expired001";
    challengeStore.set(memo, {
      memo,
      amount: "0.005",
      destination: DEST,
      resource: "/api/data",
      expires_at: new Date(Date.now() - 1000).toISOString(), // 1s in the past
      consumed: false,
    });

    const res = await app.request("/api/data", {
      headers: { "X-PAYMENT": `${TX_HASH};memo=${memo}` },
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("challenge_expired");
  });

  test("store.get() returns undefined for a lazily-purged expired entry", () => {
    const store = createChallengeStore();
    const memo = "fl-lazy001";
    store.set(memo, {
      memo,
      amount: "0.005",
      destination: DEST,
      resource: "/api/data",
      expires_at: new Date(Date.now() - 1000).toISOString(),
      consumed: false,
    });
    // First access should trigger lazy purge and return undefined.
    expect(store.get(memo)).toBeUndefined();
    // The entry should have been removed.
    expect(store.size()).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Memo reused (replay protection)
// ─────────────────────────────────────────────────────────────────────────────

describe("memo reused", () => {
  test("rejects a second payment attempt with the same memo", async () => {
    const { app } = makeApp();

    const issueRes = await app.request("/api/data");
    const { memo } = await issueRes.json();

    const restore = mockHorizonOk(memo);
    try {
      // First attempt — should succeed.
      const first = await app.request("/api/data", {
        headers: { "X-PAYMENT": `${TX_HASH};memo=${memo}` },
      });
      expect(first.status).toBe(200);

      // Second attempt with same memo — must be rejected.
      const second = await app.request("/api/data", {
        headers: { "X-PAYMENT": `${TX_HASH}bb;memo=${memo}` },
      });
      expect(second.status).toBe(402);
      const body = await second.json();
      expect(body.error).toBe("already_consumed");
    } finally { restore(); }
  });

  test("rejects re-use of the same tx_hash via replay cache", async () => {
    const { app, replayCache } = makeApp();

    // Pre-populate the tx replay cache.
    replayCache.add(TX_HASH);

    const issueRes = await app.request("/api/data");
    const { memo } = await issueRes.json();

    const res = await app.request("/api/data", {
      headers: { "X-PAYMENT": `${TX_HASH};memo=${memo}` },
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("already_consumed");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Memo for another resource
// ─────────────────────────────────────────────────────────────────────────────

describe("memo for another resource", () => {
  test("rejects a challenge issued for a different path", async () => {
    const { app, challengeStore } = makeApp();

    // Insert a challenge issued for /api/other.
    const memo = "fl-other0001";
    challengeStore.set(memo, {
      memo,
      amount: "0.005",
      destination: DEST,
      resource: "/api/other",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed: false,
    });

    const res = await app.request("/api/data", {
      headers: { "X-PAYMENT": `${TX_HASH};memo=${memo}` },
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("challenge_resource_mismatch");
    expect(body.detail).toContain("/api/other");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Missing memo (no query-string fallback)
// ─────────────────────────────────────────────────────────────────────────────

describe("missing memo", () => {
  test("rejects X-PAYMENT header with no memo segment", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/data", {
      headers: { "X-PAYMENT": TX_HASH }, // no ;memo=...
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("missing_memo");
  });

  test("does NOT fall back to query-string memo", async () => {
    const { app, challengeStore } = makeApp();

    // Put a valid challenge in the store.
    const memo = "fl-qs000001";
    challengeStore.set(memo, {
      memo,
      amount: "0.005",
      destination: DEST,
      resource: "/api/data",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed: false,
    });

    // Send the tx_hash without ;memo= but with ?memo= in the URL.
    const res = await app.request(`/api/data?memo=${memo}`, {
      headers: { "X-PAYMENT": TX_HASH },
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    // Must be missing_memo, not challenge_expired or anything else.
    expect(body.error).toBe("missing_memo");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. pathPattern opt-out
// ─────────────────────────────────────────────────────────────────────────────

describe("pathPattern", () => {
  test("skips middleware for paths that don't match the pattern", async () => {
    const app = new Hono();
    app.use(
      "/api/*",
      x402Stellar({
        ...BASE_OPTS,
        pathPattern: /^\/api\/paid/,
        challengeStore: createChallengeStore(),
      }),
    );
    app.get("/api/free", (c) => c.json({ free: true }));

    const res = await app.request("/api/free");
    expect(res.status).toBe(200);
  });
});

import { beforeEach, describe, expect, test } from "bun:test";
import type { X402PayOpts, X402PayResult } from "@flovia/x402-stellar/client";
import { Flovia } from "../src/index";

type PayCall = { sessionId?: string; url: string };
let calls: PayCall[] = [];
let payImpl: (opts: X402PayOpts) => Promise<X402PayResult>;

const provider = {
  id: "contract/1",
  contractId: "contract",
  providerId: 1,
  name: "Rates",
  endpoint: "https://provider.test/api/rate",
  priceUsdc: 0.005,
  ownerAccount: "GOWNER",
  paymentAsset: "USDC",
  category: "data",
  active: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: null,
};

const okResult = (session?: {
  id: string;
  expiresAt: string;
  remainingCalls: number | null;
}): X402PayResult => ({
  response: new Response(JSON.stringify({ data: "ok" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  }),
  data: { data: "ok" },
  payment: { txHash: "", amount: "0", memo: "", destination: "" },
  ...(session ? { session } : {}),
  elapsedMs: 1,
});

const makeSdk = () =>
  new Flovia({
    secret: "S-secret",
    payFn: (opts) => {
      calls.push(opts);
      return payImpl(opts);
    },
  });

describe("Flovia agent SDK payment sessions", () => {
  beforeEach(() => {
    calls = [];
  });

  test("reuses a session until the call cap is hit, then requests a second session", async () => {
    const maxCalls = 2;
    let active: { id: string; used: number; expiresAt: string } | null = null;
    let sessionsCreated = 0;

    payImpl = async (opts) => {
      if (active && opts.sessionId === active.id) {
        if (Date.parse(active.expiresAt) > Date.now() && active.used < maxCalls) {
          active.used += 1;
          return okResult({
            id: active.id,
            expiresAt: active.expiresAt,
            remainingCalls: maxCalls - active.used,
          });
        }
      }
      sessionsCreated += 1;
      active = {
        id: `session-${sessionsCreated}`,
        used: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      return okResult({
        id: active.id,
        expiresAt: active.expiresAt,
        remainingCalls: maxCalls - active.used,
      });
    };

    const sdk = makeSdk();

    await sdk.pay(provider);
    await sdk.pay(provider);
    expect(calls.map((c) => c.sessionId)).toEqual([undefined, "session-1"]);

    await sdk.pay(provider);
    await sdk.pay(provider);
    expect(calls.map((c) => c.sessionId)).toEqual([
      undefined,
      "session-1",
      undefined,
      "session-2",
    ]);
    expect(sessionsCreated).toBe(2);
  });

  test("drops an expired session and requests a new one", async () => {
    let sessionsCreated = 0;
    payImpl = async (opts) => {
      if (opts.sessionId) {
        return okResult({
          id: opts.sessionId,
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
          remainingCalls: 3,
        });
      }
      sessionsCreated += 1;
      return okResult({
        id: `session-${sessionsCreated}`,
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
        remainingCalls: 3,
      });
    };

    const sdk = makeSdk();
    await sdk.pay(provider);
    await sdk.pay(provider);

    expect(calls.map((c) => c.sessionId)).toEqual([undefined, undefined]);
    expect(sessionsCreated).toBe(2);
  });
});

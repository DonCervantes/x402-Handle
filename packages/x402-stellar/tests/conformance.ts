// Shared conformance suite for every x402-Stellar adapter (Hono, Express,
// Fastify, Next.js App Router). Each adapter test file mounts its own driver
// and runs this exact suite, so framework parity is enforced by CI
// (issue #206 acceptance criteria).

import { describe, expect, test } from "bun:test";
import type { X402RequestInput } from "../src/core";
import { createInMemoryReplayStore, type ReplayStore } from "../src/replay-store";
import type { VerifyResult, X402ServerConfig } from "../src/types";
import { verifyUsdcPayment } from "../src/verify";

const DESTINATION = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const MEMO = "fl-conf01";
const TX_HASH = "tx-conformance-1";

export interface ConformanceResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ConformanceDriver {
  request(headers: Record<string, string>): Promise<ConformanceResponse>;
}

export type ConformanceConfig = X402ServerConfig & {
  replayStore?: ReplayStore;
  verifyPayment?: typeof verifyUsdcPayment;
};

export type ConformanceMount = (config: ConformanceConfig) => ConformanceDriver;

const okResult: VerifyResult = {
  ok: true,
  payer: "GCONFERENCEPAYER",
  amount: "0.005",
  txHash: TX_HASH,
  memo: MEMO,
};

const expiredMemoResult: VerifyResult = {
  ok: false,
  reason: "memo_mismatch",
  detail: "challenge memo expired",
};

function baseConfig(): X402ServerConfig {
  return {
    destination: DESTINATION,
    amountUsdc: "0.005",
    network: "testnet",
    usdcIssuer: ISSUER,
  };
}

interface Harness {
  driver: ConformanceDriver;
  verifications: number;
  store: ReplayStore;
}

/**
 * Runs the adapter-agnostic acceptance suite from issue #206:
 * 402 challenge, valid payment, replay, expired memo.
 */
export function runAdapterConformance(adapterName: string, mount: ConformanceMount): void {
  function createHarness(verifyResult: () => VerifyResult): Harness {
    const store = createInMemoryReplayStore();
    const harness: Harness = {
      store,
      verifications: 0,
      driver: mount({
        ...baseConfig(),
        replayStore: store,
        verifyPayment: async () => {
          harness.verifications += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return verifyResult();
        },
      }),
    };
    return harness;
  }

  const paymentHeaders = { "x-payment": `${TX_HASH};memo=${MEMO}` };

  describe(`${adapterName} x402 adapter conformance`, () => {
    test("answers a 402 challenge when X-PAYMENT is absent", async () => {
      const harness = createHarness(() => okResult);
      const res = await harness.driver.request({});
      expect(res.status).toBe(402);
      expect(res.body.version).toBe("x402-stellar-1");
      expect(res.body.network).toBe("testnet");
      expect((res.body.asset as Record<string, string>).code).toBe("USDC");
      expect(res.body.destination).toBe(DESTINATION);
      expect(res.body.amount).toBe("0.005");
      expect(typeof res.body.memo).toBe("string");
      expect(res.body.memo as string).toHaveLength(13);
      expect(res.body.expires_at).toBeString();
      expect(res.headers["x-payment-memo"]).toBe(res.body.memo as string);
      expect(harness.verifications).toBe(0);
    });

    test("serves the paid resource once for a valid payment", async () => {
      const harness = createHarness(() => okResult);
      const res = await harness.driver.request(paymentHeaders);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.txHash).toBe(TX_HASH);
      expect(harness.verifications).toBe(1);
    });

    test("rejects a replayed payment hash with 402 already_consumed", async () => {
      const harness = createHarness(() => okResult);
      const first = await harness.driver.request(paymentHeaders);
      expect(first.status).toBe(200);

      const replay = await harness.driver.request(paymentHeaders);
      expect(replay.status).toBe(402);
      expect(replay.body.error).toBe("already_consumed");
      expect(harness.verifications).toBe(1);
    });

    test("returns 402 memo_mismatch for an expired challenge memo and allows retry", async () => {
      let verifyOk = false;
      const harness = createHarness(() => (verifyOk ? okResult : expiredMemoResult));

      const expired = await harness.driver.request(paymentHeaders);
      expect(expired.status).toBe(402);
      expect(expired.body.error).toBe("memo_mismatch");

      // La reserva fallida se libera, así que el cliente puede reintentar.
      verifyOk = true;
      const retried = await harness.driver.request(paymentHeaders);
      expect(retried.status).toBe(200);
      expect(retried.body.txHash).toBe(TX_HASH);
      expect(harness.verifications).toBe(2);
    });

    test("rejects a payment header without any memo source", async () => {
      const harness = createHarness(() => okResult);
      const res = await harness.driver.request({ "x-payment": TX_HASH });
      expect(res.status).toBe(402);
      expect(res.body.error).toBe("missing_memo");
      expect(harness.verifications).toBe(0);
    });
  });
}

export { baseConfig, okResult, expiredMemoResult, TX_HASH, MEMO };
export type { X402RequestInput };

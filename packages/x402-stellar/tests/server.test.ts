import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { x402Stellar } from "../src/server";
import { createInMemoryReplayStore } from "../src/replay-store";
import type { VerifyResult } from "../src/types";

const DESTINATION = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const MEMO = "fl-test01";

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

afterEach(() => {
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
});

interface Harness {
  app: Hono;
  verifications: number;
  successes: number;
}

function createHarness(verifyResult: () => VerifyResult, concurrencyDelayMs = 5): Harness {
  const app = new Hono();
  const harness: Harness = { app, verifications: 0, successes: 0 };

  app.use(
    "/api/*",
    x402Stellar({
      destination: DESTINATION,
      amountUsdc: "0.005",
      network: "testnet",
      usdcIssuer: ISSUER,
      replayStore: createInMemoryReplayStore(),
      verifyPayment: async () => {
        harness.verifications += 1;
        await new Promise((resolve) => setTimeout(resolve, concurrencyDelayMs));
        return verifyResult();
      },
    }),
  );

  app.get("/api/rate", (c) => {
    harness.successes += 1;
    return c.json({ pair: "EUR/USD", rate: 1.0843 });
  });

  return harness;
}

const okResult: VerifyResult = {
  ok: true,
  payer: "GDUMMYPAYER",
  amount: "0.005",
  txHash: "tx-ok",
  memo: MEMO,
};

const paymentHeaders = { "X-PAYMENT": `tx-ok;memo=${MEMO}` };

describe("x402Stellar middleware", () => {
  test("answers 402 with a challenge when no X-PAYMENT is present", async () => {
    const harness = createHarness(() => okResult);
    const res = await harness.app.request("/api/rate");
    expect(res.status).toBe(402);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.version).toBe("x402-stellar-1");
    expect(body.memo).toBeString();
    expect((body.asset as Record<string, string>).code).toBe("USDC");
  });

  test("serves the resource for a valid payment and replays 402 afterwards", async () => {
    const harness = createHarness(() => okResult);
    const first = await harness.app.request("/api/rate", { headers: paymentHeaders });
    expect(first.status).toBe(200);
    expect(harness.verifications).toBe(1);
    expect(harness.successes).toBe(1);

    const replay = await harness.app.request("/api/rate", { headers: paymentHeaders });
    expect(replay.status).toBe(402);
    const replayBody = (await replay.json()) as Record<string, unknown>;
    expect(replayBody.error).toBe("already_consumed");
    expect(harness.verifications).toBe(1);
    expect(harness.successes).toBe(1);
  });

  test("releases the reservation when verification fails, allowing retry", async () => {
    let verifyOk = false;
    const harness = createHarness(() =>
      verifyOk ? okResult : { ok: false, reason: "memo_mismatch", detail: "nope" },
    );

    const rejected = await harness.app.request("/api/rate", { headers: paymentHeaders });
    expect(rejected.status).toBe(402);
    expect(((await rejected.json()) as Record<string, unknown>).error).toBe("memo_mismatch");

    verifyOk = true;
    const retried = await harness.app.request("/api/rate", { headers: paymentHeaders });
    expect(retried.status).toBe(200);
    expect(harness.verifications).toBe(2);
  });

  test("20 parallel requests with the same hash yield exactly one 200", async () => {
    const harness = createHarness(() => okResult);
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        harness.app.request("/api/rate", { headers: paymentHeaders }),
      ),
    );

    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 402)).toHaveLength(19);

    const rejectedBodies = await Promise.all(
      responses
        .filter((res) => res.status === 402)
        .map((res) => res.json() as Promise<Record<string, unknown>>),
    );
    expect(rejectedBodies.every((body) => body.error === "already_consumed")).toBe(true);

    expect(harness.verifications).toBe(1);
    expect(harness.successes).toBe(1);
  });

  test("keeps distinct tx hashes independent under load", async () => {
    const harness = createHarness(() => okResult);
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        harness.app.request("/api/rate", {
          headers: { "X-PAYMENT": `tx-${i};memo=${MEMO}` },
        }),
      ),
    );
    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(harness.successes).toBe(20);
    expect(harness.verifications).toBe(20);
  });

  test("refuses to construct without a replay store under NODE_ENV=production", () => {
    process.env.NODE_ENV = "production";
    expect(() =>
      x402Stellar({
        destination: DESTINATION,
        amountUsdc: "0.005",
        network: "testnet",
      }),
    ).toThrow(/production/);
  });
});

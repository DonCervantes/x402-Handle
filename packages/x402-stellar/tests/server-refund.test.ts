import { afterAll, describe, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { Keypair } from "@stellar/stellar-sdk";
import { createReplayCache } from "../src/replay-cache";

const payer = Keypair.random().publicKey();
const verifyUsdcPayment = mock(async () => ({
  ok: true as const,
  payer,
  amount: "0.005",
  txHash: "verified-payment-hash",
  memo: "fl-original01",
}));
const submitUsdcRefund = mock(async () => "refund-transaction-hash");

mock.module("../src/verify", () => ({ verifyUsdcPayment }));
mock.module("../src/refund", () => ({ submitUsdcRefund }));

const { x402Stellar } = await import("../src/server");

afterAll(() => {
  mock.restore();
});

describe("x402Stellar failed delivery refunds", () => {
  test("handler throws and the refund uses the original payer and memo", async () => {
    const app = new Hono();
    app.use(
      "*",
      x402Stellar({
        destination: Keypair.random().publicKey(),
        amountUsdc: "0.005",
        network: "testnet",
        refundPolicy: "auto",
        refundSecret: "S_TEST_REFUND_SECRET",
        replayCache: createReplayCache(),
      })
    );
    app.get("/", () => {
      throw new Error("resource delivery failed");
    });

    const response = await app.request("/", {
      headers: { "X-PAYMENT": "verified-payment-hash;memo=fl-original01" },
    });
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toBe("delivery_failed");
    expect(body.refund_status).toBe("refunded");
    expect(body.refund_tx).toBe("refund-transaction-hash");
    expect(submitUsdcRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        payer,
        amountUsdc: "0.005",
        memo: "fl-original01",
        network: "testnet",
      })
    );
  });

  test("a handler 5xx response also includes the refund transaction", async () => {
    submitUsdcRefund.mockClear();
    const app = new Hono();
    app.use(
      "*",
      x402Stellar({
        destination: Keypair.random().publicKey(),
        amountUsdc: "0.005",
        network: "testnet",
        refundPolicy: "auto",
        refundSecret: "S_TEST_REFUND_SECRET",
        replayCache: createReplayCache(),
      })
    );
    app.get("/", (c) => c.json({ error: "upstream_unavailable" }, 503));

    const response = await app.request("/", {
      headers: { "X-PAYMENT": "another-verified-payment;memo=fl-original01" },
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toBe("upstream_unavailable");
    expect(body.delivery_failed).toBe(true);
    expect(body.refund_tx).toBe("refund-transaction-hash");
    expect(submitUsdcRefund).toHaveBeenCalledTimes(1);
  });
});

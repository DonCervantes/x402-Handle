import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { x402Stellar } from "../src/server";
import { createReplayCache } from "../src/replay-cache";
import {
  deliverReceiptWebhook,
  isWebhookUrlAllowed,
  signReceipt,
  verifyReceiptSignature,
  type ReceiptWebhookPayload,
} from "../src/webhooks";

const DESTINATION = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const PAYER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const ALLOWED_URL = "https://hooks.provider.test/receipt";

const fakeVerify = async (opts: {
  txHash: string;
  expected: { memo: string; amountUsdc: string };
}) => ({
  ok: true as const,
  payer: PAYER,
  amount: opts.expected.amountUsdc,
  txHash: opts.txHash,
  memo: opts.expected.memo,
});

const paidRequest = (memo: string, txHash = "tx-webhook") =>
  new Request("http://test/api/rate", {
    headers: { "X-PAYMENT": `${txHash};memo=${memo}` },
  });

const makeApp = (
  fetchImpl: typeof fetch,
  extra: { allowlist?: string[]; maxAttempts?: number } = {},
) => {
  let handlerCalls = 0;
  const app = new Hono();
  app.use(
    "/api/*",
    x402Stellar({
      destination: DESTINATION,
      amountUsdc: "0.005",
      network: "testnet",
      challengeTtlSec: 60,
      replayCache: createReplayCache(),
      verifyPayment: fakeVerify as never,
      receiptWebhook: {
        providerId: "provider-1",
        secret: "test-secret",
        urls: [ALLOWED_URL],
        allowlist: extra.allowlist ?? ["https://hooks.provider.test"],
        maxAttempts: extra.maxAttempts ?? 3,
        baseDelayMs: 0,
        fetchImpl,
      },
    }),
  );
  app.get("/api/rate", (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });
  return { app, handlerCalls: () => handlerCalls };
};

const challengeOf = async (res: Response) => (await res.json()) as Record<string, any>;

describe("x402-stellar receipt webhooks", () => {
  test("posts a signed receipt after a verified payment", async () => {
    const deliveries: Array<{ url: string; headers: Headers; body: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      deliveries.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const { app, handlerCalls } = makeApp(fetchImpl);
    const challenge = await challengeOf(await app.request("http://test/api/rate"));
    const paid = await app.request(paidRequest(challenge.memo));

    expect(paid.status).toBe(200);
    expect(handlerCalls()).toBe(1);
    expect(deliveries).toHaveLength(1);
    const delivery = deliveries[0]!;
    expect(delivery.url).toBe(ALLOWED_URL);
    expect(delivery.headers.get("idempotency-key")).toBe("tx-webhook");

    const payload = JSON.parse(delivery.body) as ReceiptWebhookPayload;
    expect(payload).toEqual({
      event: "x402.payment.verified",
      providerId: "provider-1",
      txHash: "tx-webhook",
      amount: "0.005",
      payer: PAYER,
      memo: challenge.memo,
      sessionId: null,
      createdAt: expect.any(String),
    });

    const timestampSec = Number(delivery.headers.get("x-x402-receipt-timestamp"));
    const signature = delivery.headers.get("x-x402-receipt-signature") ?? "";
    expect(
      verifyReceiptSignature({
        payload: delivery.body,
        signature,
        secret: "test-secret",
        timestampSec,
      }),
    ).toBe(true);
    expect(
      verifyReceiptSignature({
        payload: delivery.body,
        signature,
        secret: "wrong-secret",
        timestampSec,
      }),
    ).toBe(false);
  });

  test("rejects bad signatures and non-allowlisted webhook URLs", async () => {
    const payload = JSON.stringify({
      event: "x402.payment.verified",
      providerId: "provider-1",
      txHash: "tx-1",
      amount: "0.005",
      payer: PAYER,
      memo: "fl-memo",
      sessionId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const timestampSec = 1_800_000_000;
    const signature = signReceipt(payload, "test-secret", timestampSec);

    expect(
      verifyReceiptSignature({
        payload,
        signature,
        secret: "test-secret",
        timestampSec,
        nowSec: timestampSec,
      }),
    ).toBe(true);
    expect(
      verifyReceiptSignature({
        payload: payload.replace("0.005", "0.500"),
        signature,
        secret: "test-secret",
        timestampSec,
        nowSec: timestampSec,
      }),
    ).toBe(false);
    expect(
      verifyReceiptSignature({
        payload,
        signature: "sha256=deadbeef",
        secret: "test-secret",
        timestampSec,
        nowSec: timestampSec,
      }),
    ).toBe(false);
    expect(
      verifyReceiptSignature({
        payload,
        signature,
        secret: "test-secret",
        timestampSec,
        nowSec: timestampSec + 10_000,
      }),
    ).toBe(false);

    expect(isWebhookUrlAllowed(ALLOWED_URL, ["https://hooks.provider.test"])).toBe(true);
    expect(isWebhookUrlAllowed(ALLOWED_URL, ["https://other.test"])).toBe(false);

    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const result = await deliverReceiptWebhook(
      {
        providerId: "provider-1",
        secret: "test-secret",
        urls: ["https://evil.test/hook", ALLOWED_URL],
        allowlist: ["https://hooks.provider.test"],
        baseDelayMs: 0,
        fetchImpl,
      },
      JSON.parse(payload) as ReceiptWebhookPayload,
    );

    expect(result.delivered).toBe(true);
    expect(result.attempts).toBe(1);
    expect(calls).toBe(1);
  });

  test("retries failed deliveries with backoff and never unlocks the resource twice", async () => {
    const deliveries: Array<{ body: string; idempotencyKey: string | null }> = [];
    let webhookAttempts = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      deliveries.push({
        body: String(init?.body),
        idempotencyKey: new Headers(init?.headers).get("idempotency-key"),
      });
      webhookAttempts += 1;
      return new Response("flaky", { status: webhookAttempts < 3 ? 503 : 200 });
    }) as typeof fetch;

    const { app, handlerCalls } = makeApp(fetchImpl);
    const challenge = await challengeOf(await app.request("http://test/api/rate"));
    const originalError = console.error;
    console.error = () => {};
    try {
      const paid = await app.request(paidRequest(challenge.memo));
      expect(paid.status).toBe(200);
      expect(webhookAttempts).toBe(3);
      expect(handlerCalls()).toBe(1);
      expect(deliveries.map((d) => d.body)).toEqual([
        deliveries[0]?.body,
        deliveries[0]?.body,
        deliveries[0]?.body,
      ]);
      expect(deliveries.every((d) => d.idempotencyKey === "tx-webhook")).toBe(true);

      const replay = await app.request(paidRequest(challenge.memo));
      expect(replay.status).toBe(402);
      expect(((await replay.json()) as { error: string }).error).toBe("already_consumed");
      expect(handlerCalls()).toBe(1);
      expect(webhookAttempts).toBe(3);
    } finally {
      console.error = originalError;
    }
  });

  test("a webhook that never succeeds still delivers the resource exactly once", async () => {
    let webhookAttempts = 0;
    const fetchImpl = (async () => {
      webhookAttempts += 1;
      return new Response("down", { status: 500 });
    }) as unknown as typeof fetch;

    const { app, handlerCalls } = makeApp(fetchImpl, { maxAttempts: 2 });
    const challenge = await challengeOf(await app.request("http://test/api/rate"));
    const originalError = console.error;
    console.error = () => {};
    try {
      const paid = await app.request(paidRequest(challenge.memo, "tx-down"));
      expect(paid.status).toBe(200);
      expect(webhookAttempts).toBe(2);
      expect(handlerCalls()).toBe(1);
    } finally {
      console.error = originalError;
    }
  });
});

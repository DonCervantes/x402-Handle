import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { x402Stellar } from "../src/server";
import { createReplayCache } from "../src/replay-cache";
import { createSessionStore } from "../src/sessions";
import { x402Pay } from "../src/client";

const DESTINATION = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const PAYER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const fakeVerify = async (opts: {
  txHash: string;
  expected: { memo: string; amountUsdc: string; destination: string };
}) => ({
  ok: true as const,
  payer: PAYER,
  amount: opts.expected.amountUsdc,
  txHash: opts.txHash,
  memo: opts.expected.memo,
});

const makeApp = (store = createSessionStore()) => {
  const app = new Hono();
  app.use(
    "/api/*",
    x402Stellar({
      destination: DESTINATION,
      amountUsdc: "0.005",
      network: "testnet",
      challengeTtlSec: 60,
      session: { maxCalls: 2, windowSec: 30, amountUsdc: "0.01" },
      replayCache: createReplayCache(),
      sessionStore: store,
      verifyPayment: fakeVerify as never,
    }),
  );
  app.get("/api/rate", (c) => c.json({ ok: true, payment: c.get("x402Payment" as never) }));
  return app;
};

const challengeOf = async (res: Response) => (await res.json()) as Record<string, any>;

describe("x402-stellar payment sessions", () => {
  test("advertises a server-issued session and activates it after one payment", async () => {
    const app = makeApp();
    const first = await app.request("http://test/api/rate");
    const challenge = await challengeOf(first);

    expect(first.status).toBe(402);
    expect(challenge.session).toEqual({
      amount: "0.01",
      maxCalls: 2,
      windowSec: 30,
    });
    expect(challenge.memo).toMatch(/^fl-[0-9a-f]{20}$/);

    const paid = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT": `tx-one;memo=${challenge.memo}` },
    });
    expect(paid.status).toBe(200);
    expect(paid.headers.get("x-payment-session")).toBe(challenge.memo);
    expect(paid.headers.get("x-payment-session-remaining")).toBe("1");
  });

  test("reuses a session up to the call cap, then requires a second session", async () => {
    const app = makeApp();
    const challenge = await challengeOf(await app.request("http://test/api/rate"));
    const paid = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT": `tx-one;memo=${challenge.memo}` },
    });
    expect(paid.status).toBe(200);

    const reused = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT-SESSION": challenge.memo },
    });
    expect(reused.status).toBe(200);
    expect(reused.headers.get("x-payment-session-remaining")).toBe("0");

    const exhausted = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT-SESSION": challenge.memo },
    });
    expect(exhausted.status).toBe(402);
    const next = await challengeOf(exhausted);
    expect(next.error).toBe("session_exhausted");
    expect(next.memo).not.toBe(challenge.memo);
    expect(next.session.maxCalls).toBe(2);

    const second = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT": `tx-two;memo=${next.memo}` },
    });
    expect(second.status).toBe(200);
    expect(second.headers.get("x-payment-session")).toBe(next.memo);
  });

  test("rejects client-supplied session ids that were not issued by the server", async () => {
    const app = makeApp();
    const res = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT": "tx-forged;memo=fl-clientmade0000000000" },
    });
    expect(res.status).toBe(402);
    expect((await challengeOf(res)).error).toBe("challenge_expired");
  });

  test("expires a pending challenge and an active session by its window", async () => {
    let clock = 1_000_000;
    const store = createSessionStore({ now: () => clock });
    const app = makeApp(store);

    const pending = await challengeOf(await app.request("http://test/api/rate"));
    clock += 61_000;
    const late = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT": `tx-late;memo=${pending.memo}` },
    });
    expect(late.status).toBe(402);
    expect((await challengeOf(late)).error).toBe("challenge_expired");

    const fresh = await challengeOf(await app.request("http://test/api/rate"));
    const paid = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT": `tx-ok;memo=${fresh.memo}` },
    });
    expect(paid.status).toBe(200);

    clock += 30_000;
    const expired = await app.request("http://test/api/rate", {
      headers: { "X-PAYMENT-SESSION": fresh.memo },
    });
    expect(expired.status).toBe(402);
    expect((await challengeOf(expired)).error).toBe("session_expired");
  });

  test("binds a session to a single scope", async () => {
    const app = new Hono();
    app.use(
      "/api/*",
      x402Stellar({
        destination: DESTINATION,
        amountUsdc: "0.005",
        network: "testnet",
        challengeTtlSec: 60,
        session: { maxCalls: 3, windowSec: 30 },
        replayCache: createReplayCache(),
        verifyPayment: fakeVerify as never,
      }),
    );
    app.get("/api/a", (c) => c.json({ ok: "a" }));
    app.get("/api/b", (c) => c.json({ ok: "b" }));

    const challenge = await challengeOf(await app.request("http://test/api/a"));
    const paid = await app.request("http://test/api/a", {
      headers: { "X-PAYMENT": `tx-scope;memo=${challenge.memo}` },
    });
    expect(paid.status).toBe(200);
    const b = await app.request("http://test/api/b", {
      headers: { "X-PAYMENT-SESSION": challenge.memo },
    });
    expect(b.status).toBe(402);
    expect((await challengeOf(b)).error).toBe("session_scope_mismatch");
  });

  test("client reuses a session id and parses session headers without paying", async () => {
    const seen: Array<string | null> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers ?? {}).get("x-payment-session"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-payment-session": "fl-session",
          "x-payment-session-expires-at": "2030-01-01T00:00:00.000Z",
          "x-payment-session-remaining": "2",
        },
      });
    }) as typeof fetch;

    const result = await x402Pay({
      url: "https://provider.test/api/rate",
      agentSecret: "S0000000000000000000000000000000000000000000000000000001",
      network: "testnet",
      sessionId: "fl-session",
      fetchImpl,
    });

    expect(seen).toEqual(["fl-session"]);
    expect(result.response.status).toBe(200);
    expect(result.session).toEqual({
      id: "fl-session",
      expiresAt: "2030-01-01T00:00:00.000Z",
      remainingCalls: 2,
    });
  });
});

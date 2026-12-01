import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fixtureAnalyticsDataSource } from "../src/data/analytics-source";
import { knownCustomerIntelligenceAddress } from "../src/data/phase-b-demo";
import { createBffHandler } from "../src/http";
import { createCorsPolicy, resolveCorsConfig } from "../src/http/cors";
import {
  DEFAULT_RATE_LIMIT_RULES,
  type RateLimitConfig,
  createRateLimiter,
  resolveClientAddress,
  resolveRateLimitConfig,
} from "../src/http/rate-limit";

const APP_ORIGIN = "https://demo.flovia402.com";
const explanationPath = `/customers/${knownCustomerIntelligenceAddress}/llm/upsell-explanation`;
const workflowIntentPath = `/customers/${knownCustomerIntelligenceAddress}/llm/workflow-intent`;

const envBackup = {
  hitpay: process.env.HITPAY_API_KEY,
  refresh: process.env.BFF_X402_REFRESH_TOKEN,
};

beforeEach(() => {
  delete process.env.HITPAY_API_KEY;
  delete process.env.BFF_X402_REFRESH_TOKEN;
});

afterEach(() => {
  if (envBackup.hitpay === undefined) delete process.env.HITPAY_API_KEY;
  else process.env.HITPAY_API_KEY = envBackup.hitpay;
  if (envBackup.refresh === undefined) delete process.env.BFF_X402_REFRESH_TOKEN;
  else process.env.BFF_X402_REFRESH_TOKEN = envBackup.refresh;
});

// Stand-in for Bun's server: a fixed socket address, and a no-op idle timeout.
const fromSocket = (address: string) => ({
  timeout: () => {},
  requestIP: () => ({ address }),
});

const makeHandler = ({
  env = { BFF_CORS_ALLOWED_ORIGINS: APP_ORIGIN } as NodeJS.ProcessEnv,
  rules = {} as Partial<RateLimitConfig["rules"]>,
  trustedProxyHops = 0,
  now,
}: {
  env?: NodeJS.ProcessEnv;
  rules?: Partial<RateLimitConfig["rules"]>;
  trustedProxyHops?: number;
  now?: () => number;
} = {}) =>
  createBffHandler(fixtureAnalyticsDataSource, null, undefined, undefined, {
    cors: createCorsPolicy(resolveCorsConfig(env)),
    rateLimiter: createRateLimiter({
      rules: { ...DEFAULT_RATE_LIMIT_RULES, ...rules },
      trustedProxyHops,
      now,
    }),
  });

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { headers });

const pay = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/stellar/playground/pay", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    // No providerId, so a request that gets through stops at 400 and never pays.
    body: JSON.stringify({}),
  });

describe("CORS origin allowlist", () => {
  test("403 for an Origin that is not on the allowlist", async () => {
    const response = await makeHandler()(get("/health", { origin: "https://evil.example" }));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(403);
    expect(body.error).toBe("forbidden");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("403 before a disallowed Origin can reach the pay route", async () => {
    const response = await makeHandler()(pay({ origin: "https://evil.example" }));
    expect(response.status).toBe(403);
  });

  test("echoes an allowed Origin on normal responses", async () => {
    const response = await makeHandler()(get("/health", { origin: APP_ORIGIN }));

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    expect(response.headers.get("vary")).toContain("Origin");
  });

  test("204 preflight for an allowed Origin", async () => {
    const response = await makeHandler()(
      new Request("http://localhost/stellar/playground/pay", {
        method: "OPTIONS",
        headers: {
          origin: APP_ORIGIN,
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    expect(response.headers.get("access-control-allow-headers")).toContain("content-type");
  });

  test("403 preflight for a disallowed Origin", async () => {
    const response = await makeHandler()(
      new Request("http://localhost/stellar/playground/pay", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
      }),
    );
    expect(response.status).toBe(403);
  });

  test("requests without an Origin header (curl, cron, server-side fetch) still route", async () => {
    const response = await makeHandler()(get("/health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("fails closed in production when the allowlist is unset, even for localhost", async () => {
    for (const env of [{ NODE_ENV: "production" }, { BFF_BRANCH_NAME: "main" }]) {
      const config = resolveCorsConfig(env);
      expect(config.failClosed).toBe(true);

      const handler = makeHandler({ env });
      for (const origin of [APP_ORIGIN, "http://localhost:3333"]) {
        expect((await handler(get("/health", { origin }))).status, origin).toBe(403);
      }
      expect((await handler(get("/health"))).status).toBe(200);
    }
  });

  test("outside production an unset allowlist only lets loopback origins through", async () => {
    const handler = makeHandler({ env: {} });

    expect((await handler(get("/health", { origin: "http://localhost:3333" }))).status).toBe(200);
    expect((await handler(get("/health", { origin: "http://127.0.0.1:3000" }))).status).toBe(200);
    expect((await handler(get("/health", { origin: APP_ORIGIN }))).status).toBe(403);
  });

  test("an explicit allowlist does not add a localhost fallback", async () => {
    const response = await makeHandler()(get("/health", { origin: "http://localhost:3333" }));
    expect(response.status).toBe(403);
  });

  test("normalizes configured origins and rejects junk", () => {
    const config = resolveCorsConfig({
      BFF_CORS_ALLOWED_ORIGINS: " https://demo.flovia402.com/ , https://app.example:8443 ",
    });
    expect([...config.allowedOrigins]).toEqual([
      "https://demo.flovia402.com",
      "https://app.example:8443",
    ]);
    expect(() => resolveCorsConfig({ BFF_CORS_ALLOWED_ORIGINS: "demo.flovia402.com" })).toThrow();
  });
});

describe("per-IP rate limits", () => {
  test("429 on the Nth pay call from one address", async () => {
    const handler = makeHandler({ rules: { pay: { max: 2, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");

    expect((await handler(pay(), socket)).status).toBe(400);
    expect((await handler(pay(), socket)).status).toBe(400);

    const response = await handler(pay(), socket);
    const body = (await response.json()) as { error: string };
    expect(response.status).toBe(429);
    expect(body.error).toBe("rate_limited");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("429 responses keep CORS headers so the browser can read them", async () => {
    const handler = makeHandler({ rules: { pay: { max: 1, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");

    await handler(pay({ origin: APP_ORIGIN }), socket);
    const response = await handler(pay({ origin: APP_ORIGIN }), socket);

    expect(response.status).toBe(429);
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
  });

  test("showcase /pay and /paid share the pay bucket", async () => {
    const handler = makeHandler({ rules: { pay: { max: 2, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");

    expect((await handler(pay(), socket)).status).toBe(400);
    // HitPay is unconfigured here, so this stops at 503 without calling HitPay.
    expect((await handler(get("/showcase/hitpay-mpp/paid"), socket)).status).toBe(503);
    expect((await handler(get("/showcase/stripe-mpp/paid"), socket)).status).toBe(429);
    expect(
      (
        await handler(
          new Request("http://localhost/showcase/solana-mpp/pay", { method: "POST" }),
          socket,
        )
      ).status,
    ).toBe(429);
  });

  test("429 on the Nth LLM call, shared across the generating routes", async () => {
    const handler = makeHandler({ rules: { llm: { max: 2, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");

    expect((await handler(get(explanationPath), socket)).status).not.toBe(429);
    expect((await handler(get(workflowIntentPath), socket)).status).not.toBe(429);
    expect((await handler(get(explanationPath), socket)).status).toBe(429);
  });

  test("429 on the Nth refresh call, before the token check", async () => {
    const handler = makeHandler({ rules: { refresh: { max: 2, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");
    const refresh = () =>
      new Request("http://localhost/aeo/x402/refresh", {
        method: "POST",
        headers: { authorization: "Bearer guess" },
      });

    expect((await handler(refresh(), socket)).status).toBe(403);
    expect((await handler(refresh(), socket)).status).toBe(403);
    expect((await handler(refresh(), socket)).status).toBe(429);
  });

  test("buckets are separate per route group and per address", async () => {
    const handler = makeHandler({
      rules: { pay: { max: 1, windowMs: 60_000 }, llm: { max: 1, windowMs: 60_000 } },
    });

    expect((await handler(pay(), fromSocket("203.0.113.7"))).status).toBe(400);
    expect((await handler(pay(), fromSocket("203.0.113.7"))).status).toBe(429);
    expect((await handler(pay(), fromSocket("203.0.113.8"))).status).toBe(400);
    expect((await handler(get(explanationPath), fromSocket("203.0.113.7"))).status).not.toBe(429);
  });

  test("read routes are not limited", async () => {
    const handler = makeHandler({ rules: { pay: { max: 1, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");
    for (let i = 0; i < 5; i += 1) {
      expect((await handler(get("/providers"), socket)).status).toBe(200);
    }
  });

  test("the window resets", async () => {
    let clock = 0;
    const handler = makeHandler({
      rules: { pay: { max: 1, windowMs: 1000 } },
      now: () => clock,
    });
    const socket = fromSocket("203.0.113.7");

    expect((await handler(pay(), socket)).status).toBe(400);
    expect((await handler(pay(), socket)).status).toBe(429);
    clock += 1000;
    expect((await handler(pay(), socket)).status).toBe(400);
  });

  test("a spoofed X-Forwarded-For does not reset the bucket when no proxy is trusted", async () => {
    const handler = makeHandler({ rules: { pay: { max: 2, windowMs: 60_000 } } });
    const socket = fromSocket("203.0.113.7");

    expect((await handler(pay({ "x-forwarded-for": "10.0.0.1" }), socket)).status).toBe(400);
    expect((await handler(pay({ "x-forwarded-for": "10.0.0.2" }), socket)).status).toBe(400);
    const response = await handler(pay({ "x-forwarded-for": "10.0.0.3, 10.0.0.4" }), socket);
    expect(response.status).toBe(429);
  });

  test("behind one trusted proxy, only the hop the proxy wrote is used", async () => {
    const handler = makeHandler({
      rules: { pay: { max: 2, windowMs: 60_000 } },
      trustedProxyHops: 1,
    });
    const proxy = fromSocket("172.18.0.2");

    // The client prepends junk; the proxy appends the real peer address last.
    expect((await handler(pay({ "x-forwarded-for": "1.1.1.1, 198.51.100.9" }), proxy)).status).toBe(
      400,
    );
    expect((await handler(pay({ "x-forwarded-for": "2.2.2.2, 198.51.100.9" }), proxy)).status).toBe(
      400,
    );
    expect((await handler(pay({ "x-forwarded-for": "3.3.3.3, 198.51.100.9" }), proxy)).status).toBe(
      429,
    );

    // A different real client behind the same proxy has its own bucket.
    expect((await handler(pay({ "x-forwarded-for": "198.51.100.10" }), proxy)).status).toBe(400);
  });
});

describe("rate limit configuration", () => {
  test("client address ignores X-Forwarded-For with zero trusted hops", () => {
    const request = get("/", { "x-forwarded-for": "9.9.9.9" });
    expect(resolveClientAddress(request, fromSocket("203.0.113.7"), 0)).toBe("203.0.113.7");
    expect(resolveClientAddress(request, undefined, 0)).toBe("unknown");
  });

  test("falls back to the socket when X-Forwarded-For is shorter than the trusted hops", () => {
    const request = get("/", { "x-forwarded-for": "9.9.9.9" });
    expect(resolveClientAddress(request, fromSocket("203.0.113.7"), 2)).toBe("203.0.113.7");
    expect(resolveClientAddress(get("/"), fromSocket("203.0.113.7"), 1)).toBe("203.0.113.7");
  });

  test("reads limits and proxy hops from the environment", () => {
    expect(
      resolveRateLimitConfig({
        BFF_PAY_RATE_LIMIT_MAX: "3",
        BFF_PAY_RATE_LIMIT_WINDOW_MS: "5000",
        BFF_LLM_RATE_LIMIT_MAX: "7",
        BFF_TRUSTED_PROXY_HOPS: "1",
      }),
    ).toEqual({
      rules: {
        pay: { max: 3, windowMs: 5000 },
        llm: { max: 7, windowMs: DEFAULT_RATE_LIMIT_RULES.llm.windowMs },
        refresh: DEFAULT_RATE_LIMIT_RULES.refresh,
      },
      trustedProxyHops: 1,
    });
  });

  test("ignores invalid values", () => {
    expect(
      resolveRateLimitConfig({
        BFF_PAY_RATE_LIMIT_MAX: "0",
        BFF_LLM_RATE_LIMIT_WINDOW_MS: "-5",
        BFF_TRUSTED_PROXY_HOPS: "two",
      }),
    ).toEqual({ rules: DEFAULT_RATE_LIMIT_RULES, trustedProxyHops: 0 });
  });
});

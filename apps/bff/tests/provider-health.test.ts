import { describe, expect, test } from "bun:test";
import { validateStellarProviderHealthResponse } from "contracts";
import { createBffHandler } from "../src/http";
import {
  type ProviderHealthRegistry,
  createProviderHealthService,
} from "../src/data/provider-health";

const providers = [
  { id: "contract/1", endpoint: "https://provider.test/api/rate" },
  { id: "contract/2", endpoint: "https://other.test/api/data" },
];

const makeRegistry = (
  lastPayments: Record<string, string> = { "contract/1": "2026-12-18T10:00:00.000Z" },
): ProviderHealthRegistry => ({
  async listProviders() {
    return providers;
  },
  async lastSuccessfulPaymentTimes() {
    return new Map(Object.entries(lastPayments));
  },
});

describe("provider health service", () => {
  test("exposes last successful payment and derives recent probe status without spending a wallet", async () => {
    let now = 1_000_000;
    const requests: Array<{ url: string; headers: Headers; hasBody: boolean }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        hasBody: init?.body !== undefined,
      });
      const status = String(input).includes("other.test") ? 500 : 402;
      return new Response("", { status });
    }) as typeof fetch;

    const service = createProviderHealthService({
      registry: makeRegistry(),
      fetchImpl,
      now: () => now,
      env: { BFF_PROVIDER_PROBE_INTERVAL_SEC: "60" },
    });

    const health = validateStellarProviderHealthResponse(await service.getHealth());
    expect(health.source).toBe("registry");
    expect(health.probe).toEqual({ enabled: true, intervalSec: 60 });
    expect(health.providers).toEqual([
      {
        providerId: "contract/1",
        lastSuccessfulPaymentAt: "2026-12-18T10:00:00.000Z",
        probe: {
          status: "ok",
          checkedAt: new Date(1_000_000).toISOString(),
          latencyMs: 0,
          httpStatus: 402,
        },
      },
      {
        providerId: "contract/2",
        lastSuccessfulPaymentAt: null,
        probe: {
          status: "degraded",
          checkedAt: new Date(1_000_000).toISOString(),
          latencyMs: 0,
          httpStatus: 500,
        },
      },
    ]);
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.headers.has("x-payment")).toBe(false);
      expect(req.headers.has("authorization")).toBe(false);
      expect(req.hasBody).toBe(false);
    }

    // Within the interval: cached, no additional outbound probes.
    await service.getHealth();
    expect(requests).toHaveLength(2);

    // After the interval: probes refresh.
    now += 61_000;
    await service.getHealth();
    expect(requests).toHaveLength(4);
  });

  test("returns an explicit fixture source and invents no health data", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("", { status: 402 });
    }) as unknown as typeof fetch;
    const service = createProviderHealthService({
      registry: makeRegistry(),
      fetchImpl,
      env: { BFF_ANALYTICS_SOURCE: "fixture" },
    });

    const health = validateStellarProviderHealthResponse(await service.getHealth());
    expect(health.source).toBe("fixture");
    expect(health.providers).toEqual([]);
    expect(calls).toBe(0);
  });

  test("can disable probes while still reporting indexed payments", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("", { status: 402 });
    }) as unknown as typeof fetch;
    const service = createProviderHealthService({
      registry: makeRegistry(),
      fetchImpl,
      env: { BFF_PROVIDER_PROBE_ENABLED: "false" },
    });

    const health = validateStellarProviderHealthResponse(await service.getHealth());
    expect(health.probe.enabled).toBe(false);
    expect(calls).toBe(0);
    expect(health.providers[0]).toEqual({
      providerId: "contract/1",
      lastSuccessfulPaymentAt: "2026-12-18T10:00:00.000Z",
      probe: {
        status: "unknown",
        checkedAt: null,
        latencyMs: null,
        httpStatus: null,
      },
    });
  });

  test("marks network errors as degraded with no fabricated HTTP status", async () => {
    const fetchImpl = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const service = createProviderHealthService({
      registry: makeRegistry({}),
      fetchImpl,
      now: () => 1_000_000,
      env: {},
    });

    const health = validateStellarProviderHealthResponse(await service.getHealth());
    expect(health.providers[0]?.probe).toEqual({
      status: "degraded",
      checkedAt: new Date(1_000_000).toISOString(),
      latencyMs: 0,
      httpStatus: null,
    });
  });
});

describe("GET /stellar/providers/health route", () => {
  test("serves schema-valid health while analytics is still loading and rejects POST", async () => {
    const payload = validateStellarProviderHealthResponse({
      generatedAt: "2026-12-18T10:00:00.000Z",
      source: "registry",
      probe: { enabled: true, intervalSec: 60 },
      providers: [
        {
          providerId: "contract/1",
          lastSuccessfulPaymentAt: "2026-12-18T09:00:00.000Z",
          probe: {
            status: "ok",
            checkedAt: "2026-12-18T09:59:00.000Z",
            latencyMs: 42,
            httpStatus: 402,
          },
        },
      ],
    });
    const handler = createBffHandler(
      new Promise<never>(() => {}),
      null,
      { commitHash: "abc123def456", startedAt: "2026-12-18T00:00:00.000Z" },
      undefined,
      {
        async getHealth() {
          return payload;
        },
      },
    );

    const response = await handler(new Request("http://localhost/stellar/providers/health"));
    expect(response.status).toBe(200);
    expect(validateStellarProviderHealthResponse(await response.json())).toEqual(payload);

    const post = await handler(
      new Request("http://localhost/stellar/providers/health", { method: "POST" }),
    );
    expect(post.status).toBe(405);
  });
});

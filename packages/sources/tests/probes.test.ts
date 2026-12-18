import { describe, expect, test } from "bun:test";
import {
  matchProbeChallenge,
  parseProbeChallenge,
  probeProviderEndpoint,
  summarizeProbes,
  type ProbeResult,
} from "../src/probes";
import { probes } from "../src/index";

const DESTINATION = `G${"A".repeat(55)}`;
const WRONG_DESTINATION = `G${"B".repeat(55)}`;
const TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const target = {
  endpoint: "https://api.example.com/rate",
  priceUsdc: 0.005,
  ownerAccount: DESTINATION,
  paymentAsset: "USDC",
};

const policy = {
  requireHttps: true,
  allowlist: ["api.example.com"],
  requireAllowlist: true,
};

const resolver = async () => ["93.184.216.34"];

function makeChallenge(overrides: Record<string, unknown> = {}) {
  return {
    version: "x402-stellar-1",
    network: "testnet",
    asset: { code: "USDC", issuer: TESTNET_ISSUER },
    amount: "0.005",
    destination: DESTINATION,
    memo: "probe-memo",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 402): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseProbeChallenge / matchProbeChallenge", () => {
  test("parses and matches a valid testnet USDC challenge", () => {
    const challenge = parseProbeChallenge(makeChallenge());
    expect(challenge).not.toBeNull();
    if (!challenge) return;
    expect(matchProbeChallenge(challenge, target)).toEqual({ ok: true });
  });

  test("numeric-equivalent amounts match (0.0050 == 0.005)", () => {
    const challenge = parseProbeChallenge(makeChallenge({ amount: "0.0050" }));
    if (!challenge) throw new Error("expected challenge");
    expect(matchProbeChallenge(challenge, target).ok).toBe(true);
  });

  test("detects destination mismatch", () => {
    const challenge = parseProbeChallenge(makeChallenge({ destination: WRONG_DESTINATION }));
    if (!challenge) throw new Error("expected challenge");
    const result = matchProbeChallenge(challenge, target);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe("destination_mismatch");
  });

  test("detects asset code and issuer mismatches", () => {
    const wrongCode = parseProbeChallenge(
      makeChallenge({ asset: { code: "EURC", issuer: TESTNET_ISSUER } }),
    );
    if (!wrongCode) throw new Error("expected challenge");
    const codeResult = matchProbeChallenge(wrongCode, target);
    expect(codeResult.ok).toBe(false);
    if (!codeResult.ok) expect(codeResult.status).toBe("asset_mismatch");

    const wrongIssuer = parseProbeChallenge(
      makeChallenge({ asset: { code: "USDC", issuer: WRONG_DESTINATION } }),
    );
    if (!wrongIssuer) throw new Error("expected challenge");
    const issuerResult = matchProbeChallenge(wrongIssuer, target);
    expect(issuerResult.ok).toBe(false);
    if (!issuerResult.ok) expect(issuerResult.status).toBe("asset_mismatch");
  });

  test("detects price mismatch", () => {
    const challenge = parseProbeChallenge(makeChallenge({ amount: "0.01" }));
    if (!challenge) throw new Error("expected challenge");
    const result = matchProbeChallenge(challenge, target);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe("price_mismatch");
  });

  test("rejects malformed 402 payloads", () => {
    expect(parseProbeChallenge({ error: "missing_memo" })).toBeNull();
    expect(parseProbeChallenge(makeChallenge({ version: "wrong" }))).toBeNull();
    expect(parseProbeChallenge(makeChallenge({ destination: "not-a-stellar-account" }))).toBeNull();
    expect(parseProbeChallenge(makeChallenge({ expires_at: "tomorrow" }))).toBeNull();
  });
});

describe("probeProviderEndpoint", () => {
  test("calls endpoint without X-PAYMENT and accepts a matching 402 challenge", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const result = await probeProviderEndpoint(target, {
      policy,
      resolver,
      nowMs: (() => {
        let t = 1000;
        return () => {
          const value = t;
          t += 42;
          return value;
        };
      })(),
      fetchFn: async (input, init) => {
        calls.push({ url: String(input), init });
        return jsonResponse(makeChallenge());
      },
    });

    expect(result).toEqual({
      status: "ok",
      ok: true,
      mismatch: false,
      latencyMs: 42,
      httpStatus: 402,
      detail: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.example.com/rate");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(calls[0]?.init?.redirect).toBe("manual");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("x-payment")).toBeNull();
  });

  test("flags a fixture provider returning a wrong destination as destination_mismatch", async () => {
    const result = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => jsonResponse(makeChallenge({ destination: WRONG_DESTINATION })),
    });
    expect(result.ok).toBe(false);
    expect(result.mismatch).toBe(true);
    expect(result.status).toBe("destination_mismatch");
    expect(result.httpStatus).toBe(402);
  });

  test("flags asset and price mismatches as hard mismatches", async () => {
    const asset = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () =>
        jsonResponse(makeChallenge({ asset: { code: "EURC", issuer: TESTNET_ISSUER } })),
    });
    expect(asset.status).toBe("asset_mismatch");
    expect(asset.mismatch).toBe(true);

    const price = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => jsonResponse(makeChallenge({ amount: "0.5" })),
    });
    expect(price.status).toBe("price_mismatch");
    expect(price.mismatch).toBe(true);
  });

  test("treats non-402 responses as http_error", async () => {
    const result = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => jsonResponse({ ok: true }, 200),
    });
    expect(result.status).toBe("http_error");
    expect(result.httpStatus).toBe(200);
    expect(result.ok).toBe(false);
  });

  test("does not follow redirects (no SSRF pivot) and reports http_error", async () => {
    let calls = 0;
    const result = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => {
        calls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      },
    });
    expect(calls).toBe(1);
    expect(result.status).toBe("http_error");
    expect(result.httpStatus).toBe(302);
    expect(result.detail).toContain("Redirected");
  });

  test("blocks private/allowlist violations before calling fetch", async () => {
    let called = false;
    const fetchFn = async () => {
      called = true;
      return jsonResponse(makeChallenge());
    };

    const privateDns = await probeProviderEndpoint(target, {
      policy,
      resolver: async () => ["127.0.0.1"],
      fetchFn,
    });
    expect(privateDns.status).toBe("blocked_url");
    expect(privateDns.ok).toBe(false);

    const notAllowlisted = await probeProviderEndpoint(
      { ...target, endpoint: "https://evil.example.com/rate" },
      { policy, resolver, fetchFn },
    );
    expect(notAllowlisted.status).toBe("blocked_url");

    const plainHttp = await probeProviderEndpoint(
      { ...target, endpoint: "http://api.example.com/rate" },
      { policy, resolver, fetchFn },
    );
    expect(plainHttp.status).toBe("blocked_url");
    expect(called).toBe(false);
  });

  test("reports network errors", async () => {
    const result = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(result.status).toBe("network_error");
    expect(result.detail).toContain("ECONNREFUSED");
    expect(result.httpStatus).toBeNull();
  });

  test("reports invalid JSON / invalid challenge payloads", async () => {
    const invalidPayload = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => jsonResponse({ error: "missing_memo" }),
    });
    expect(invalidPayload.status).toBe("invalid_challenge");

    const invalidJson = await probeProviderEndpoint(target, {
      policy,
      resolver,
      fetchFn: async () => new Response("not-json", { status: 402 }),
    });
    expect(invalidJson.status).toBe("invalid_challenge");
  });

  test("fails closed via default policy when allowlist env is missing", async () => {
    const originalKyb = process.env.KYB_ALLOWED_HOSTS;
    const originalProbe = process.env.PROBE_ALLOWED_HOSTS;
    delete process.env.KYB_ALLOWED_HOSTS;
    delete process.env.PROBE_ALLOWED_HOSTS;
    try {
      let called = false;
      const result = await probeProviderEndpoint(target, {
        resolver,
        fetchFn: async () => {
          called = true;
          return jsonResponse(makeChallenge());
        },
      });
      expect(result.status).toBe("blocked_url");
      expect(called).toBe(false);
    } finally {
      if (originalKyb === undefined) delete process.env.KYB_ALLOWED_HOSTS;
      else process.env.KYB_ALLOWED_HOSTS = originalKyb;
      if (originalProbe === undefined) delete process.env.PROBE_ALLOWED_HOSTS;
      else process.env.PROBE_ALLOWED_HOSTS = originalProbe;
    }
  });
});

describe("summarizeProbes", () => {
  function sample(overrides: Partial<ProbeResult> & { probedAt: string }): {
    probedAt: string;
    status: ProbeResult["status"];
    ok: boolean;
    mismatch: boolean;
    latencyMs: number | null;
    httpStatus: number | null;
  } {
    return {
      probedAt: overrides.probedAt,
      status: overrides.status ?? (overrides.ok ? "ok" : "http_error"),
      ok: overrides.ok ?? overrides.status === "ok",
      mismatch: overrides.mismatch ?? false,
      latencyMs: overrides.latencyMs ?? null,
      httpStatus: overrides.httpStatus ?? null,
    };
  }

  test("empty probe set returns neutral availability", () => {
    expect(summarizeProbes([])).toEqual({
      windowHours: 24,
      probeCount: 0,
      successCount: 0,
      uptimeRatio: 0,
      p50LatencyMs: null,
      p95LatencyMs: null,
      challengeMismatchCount: 0,
      lastProbeAt: null,
      lastSuccessAt: null,
      lastStatus: null,
      lastHttpStatus: null,
      lastLatencyMs: null,
    });
  });

  test("computes uptime, nearest-rank p50/p95 over successful probes, mismatch count and last status", () => {
    const samples = [
      sample({
        probedAt: "2026-06-30T10:00:00Z",
        status: "ok",
        ok: true,
        latencyMs: 100,
        httpStatus: 402,
      }),
      sample({
        probedAt: "2026-06-30T11:00:00Z",
        status: "ok",
        ok: true,
        latencyMs: 40,
        httpStatus: 402,
      }),
      sample({
        probedAt: "2026-06-30T12:00:00Z",
        status: "destination_mismatch",
        mismatch: true,
        latencyMs: 60,
        httpStatus: 402,
      }),
      sample({
        probedAt: "2026-06-30T13:00:00Z",
        status: "ok",
        ok: true,
        latencyMs: 20,
        httpStatus: 402,
      }),
      sample({
        probedAt: "2026-06-30T14:00:00Z",
        status: "ok",
        ok: true,
        latencyMs: 80,
        httpStatus: 402,
      }),
    ];
    const summary = summarizeProbes(samples);
    expect(summary.probeCount).toBe(5);
    expect(summary.successCount).toBe(4);
    expect(summary.uptimeRatio).toBeCloseTo(0.8, 10);
    expect(summary.p50LatencyMs).toBe(40);
    expect(summary.p95LatencyMs).toBe(100);
    expect(summary.challengeMismatchCount).toBe(1);
    expect(summary.lastProbeAt).toBe("2026-06-30T14:00:00.000Z");
    expect(summary.lastStatus).toBe("ok");
    expect(summary.lastSuccessAt).toBe("2026-06-30T14:00:00.000Z");
    expect(summary.lastLatencyMs).toBe(80);
    expect(summary.lastHttpStatus).toBe(402);
  });

  test("handles 100 samples with p50/p95 nearest rank and ignores failure latencies", () => {
    const samples = Array.from({ length: 100 }, (_, index) =>
      sample({
        probedAt: new Date(Date.UTC(2026, 5, 30, 0, index)).toISOString(),
        status: "ok",
        ok: true,
        latencyMs: index + 1,
        httpStatus: 402,
      }),
    );
    samples.push(
      sample({
        probedAt: "2026-06-30T02:00:00.000Z",
        status: "network_error",
        ok: false,
        latencyMs: 99999,
        httpStatus: null,
      }),
    );
    const summary = summarizeProbes(samples);
    expect(summary.successCount).toBe(100);
    expect(summary.probeCount).toBe(101);
    expect(summary.p50LatencyMs).toBe(50);
    expect(summary.p95LatencyMs).toBe(95);
    expect(summary.lastStatus).toBe("network_error");
    expect(summary.lastLatencyMs).toBe(99999);
  });

  test("namespace export exposes probe helpers", () => {
    expect(typeof probes.probeProviderEndpoint).toBe("function");
    expect(typeof probes.summarizeProbes).toBe("function");
  });
});

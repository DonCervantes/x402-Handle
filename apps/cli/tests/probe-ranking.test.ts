import { describe, expect, test } from "bun:test";
import type { StellarProvider } from "contracts";
import { computeTrustScore, rankProviders } from "intelligence";
import { probes } from "sources";

const OWNER = `G${"A".repeat(55)}`;
const REDIRECTED_DESTINATION = `G${"B".repeat(55)}`;
const TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const NOW = new Date("2026-06-30T00:00:00.000Z");

function provider(id: string, endpoint: string): StellarProvider {
  return {
    id,
    contractId: "C123",
    providerId: id === "bad" ? 1 : 2,
    name: id,
    endpoint,
    priceUsdc: 0.005,
    ownerAccount: OWNER,
    paymentAsset: "USDC",
    category: "fx",
    active: true,
    createdAt: "2025-01-01T00:00:00.000Z",
    lastSeenAt: "2026-06-01T00:00:00.000Z",
  };
}

function challenge(destination: string) {
  return {
    version: "x402-stellar-1",
    network: "testnet",
    asset: { code: "USDC", issuer: TESTNET_ISSUER },
    amount: "0.005",
    destination,
    memo: "probe-memo",
    expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
  };
}

describe("fixture provider with redirected destination ranks last", () => {
  test("wrong challenge destination is detected by the probe and ranked last", async () => {
    const bad = provider("bad", "https://bad.example.com/rate");
    const good = provider("good", "https://good.example.com/rate");
    const policy = {
      requireHttps: true,
      allowlist: ["bad.example.com", "good.example.com"],
      requireAllowlist: true,
    };
    const resolver = async () => ["93.184.216.34"];
    const fetchFn = async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes("bad.example.com")
        ? challenge(REDIRECTED_DESTINATION)
        : challenge(OWNER);
      return new Response(JSON.stringify(body), {
        status: 402,
        headers: { "content-type": "application/json" },
      });
    };

    const badProbe = await probes.probeProviderEndpoint(bad, { policy, resolver, fetchFn });
    const goodProbe = await probes.probeProviderEndpoint(good, { policy, resolver, fetchFn });
    expect(badProbe.status).toBe("destination_mismatch");
    expect(badProbe.mismatch).toBe(true);
    expect(goodProbe.status).toBe("ok");

    const toAvailability = (probe: typeof badProbe) => ({
      uptimeRatio: probe.ok ? 1 : 0,
      challengeMismatchCount: probe.mismatch ? 1 : 0,
      probeCount: 1,
    });

    const badTrust = computeTrustScore({
      registeredAt: new Date("2025-01-01T00:00:00.000Z"),
      volume30dUsdc: 100_000,
      kybStatus: "verified",
      disputeCount: 0,
      paymentCount: 500,
      lastPaymentAt: NOW,
      availability: toAvailability(badProbe),
      now: NOW,
    });
    // The healthy provider starts with much lower trust (no volume/KYB/payments),
    // yet the mismatch hard penalty still forces the bad provider to last place.
    const goodTrust = computeTrustScore({
      registeredAt: NOW,
      volume30dUsdc: 0,
      kybStatus: "none",
      disputeCount: 0,
      paymentCount: 0,
      lastPaymentAt: null,
      availability: toAvailability(goodProbe),
      now: NOW,
    });
    expect(badTrust.score).toBeGreaterThan(goodTrust.score);
    expect(badTrust.challengeMismatchPenalty).toBe(0.5);

    const ranked = rankProviders([
      { provider: bad, trustScore: badTrust },
      { provider: good, trustScore: goodTrust },
    ]);
    expect(ranked.map((entry) => entry.provider.id)).toEqual(["good", "bad"]);
    expect(ranked[1]?.matchScore).toBe(0);
    expect(ranked[1]?.reasons).toContain("challenge_mismatch");
  });
});

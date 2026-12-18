import { describe, expect, test } from "bun:test";
import {
  ProviderIntelligenceSchema,
  ProviderAvailabilitySchema,
  TrustScoreSchema,
  validateProviderIntelligenceResponse,
} from "../src/index";

const OWNER = `G${"A".repeat(55)}`;
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const availability = {
  windowHours: 24,
  probeCount: 12,
  successCount: 11,
  uptimeRatio: 11 / 12,
  p50LatencyMs: 120,
  p95LatencyMs: 340,
  challengeMismatchCount: 1,
  lastProbeAt: "2026-06-30T12:00:00.000Z",
  lastSuccessAt: "2026-06-30T11:55:00.000Z",
  lastStatus: "destination_mismatch" as const,
  lastHttpStatus: 402,
  lastLatencyMs: 150,
};

const trustScore = {
  score: 40,
  components: { age: 1, volume: 1, kyb: 1, claims: 1, recency: 1, availability: 0 },
  weights: {
    age: 0.15,
    volume: 0.25,
    kyb: 0.25,
    claims: 0.15,
    recency: 0.1,
    availability: 0.1,
  },
  challengeMismatchPenalty: 0.5,
  computedAt: "2026-06-30T12:00:00.000Z",
};

const intelligence = {
  provider: {
    id: "C123/1",
    contractId: "C123",
    providerId: 1,
    name: "Fixture FX",
    endpoint: "https://fx.example.com/rate",
    priceUsdc: 0.005,
    ownerAccount: OWNER,
    paymentAsset: "USDC",
    category: "fx",
    active: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-06-01T00:00:00.000Z",
  },
  kyb: { status: "verified" as const },
  financial: {
    volume30dUsdc: 1000,
    paymentCount30d: 20,
    uniquePayers30d: 5,
    lastPaymentAt: "2026-06-29T00:00:00.000Z",
  },
  availability,
  trustScore,
};

describe("stellar provider availability contracts", () => {
  test("accepts provider intelligence with availability and challenge mismatch penalty", () => {
    const parsed = validateProviderIntelligenceResponse(intelligence);
    expect(parsed.availability.challengeMismatchCount).toBe(1);
    expect(parsed.trustScore.components.availability).toBe(0);
    expect(parsed.trustScore.challengeMismatchPenalty).toBe(0.5);
    expect(ProviderIntelligenceSchema.safeParse(intelligence).success).toBe(true);
  });

  test("rejects intelligence missing availability", () => {
    const { availability: _missing, ...withoutAvailability } = intelligence;
    expect(ProviderIntelligenceSchema.safeParse(withoutAvailability).success).toBe(false);
  });

  test("rejects unknown probe status", () => {
    expect(
      ProviderAvailabilitySchema.safeParse({ ...availability, lastStatus: "redirected_elsewhere" })
        .success,
    ).toBe(false);
  });

  test("rejects trust score weights that do not include the 10% availability factor", () => {
    const { availability: _availability, ...weightsWithoutAvailability } = trustScore.weights;
    expect(
      TrustScoreSchema.safeParse({
        ...trustScore,
        weights: weightsWithoutAvailability,
      }).success,
    ).toBe(false);
  });

  test("accepts TrustScore without optional mismatch penalty (backwards compatible)", () => {
    const { challengeMismatchPenalty: _penalty, ...legacyTrustScore } = trustScore;
    expect(TrustScoreSchema.safeParse(legacyTrustScore).success).toBe(true);
  });

  test("rejects availability ratios outside [0, 1]", () => {
    expect(
      ProviderAvailabilitySchema.safeParse({ ...availability, uptimeRatio: 1.1 }).success,
    ).toBe(false);
  });

  test("fixture issuer constant remains a valid registry asset", () => {
    expect(ISSUER).toMatch(/^G[A-Z2-7]{55}$/);
  });
});

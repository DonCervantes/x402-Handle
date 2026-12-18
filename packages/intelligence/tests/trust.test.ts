import { describe, expect, test } from "bun:test";
import {
  CHALLENGE_MISMATCH_PENALTY,
  TRUST_SCORE_WEIGHTS,
  ageFactor,
  availabilityFactor,
  challengeMismatchPenalty,
  claimsFactor,
  computeTrustScore,
  kybFactor,
  recencyFactor,
  volumeFactor,
} from "../src/trust";

const NOW = new Date("2026-06-30T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

describe("ageFactor", () => {
  test("0 días → 0", () => expect(ageFactor(NOW, NOW)).toBe(0));
  test("45 días → 0.5", () => expect(ageFactor(daysAgo(45), NOW)).toBeCloseTo(0.5, 5));
  test("90 días → 1 (cap)", () => expect(ageFactor(daysAgo(90), NOW)).toBe(1));
  test("180 días → 1 (no excede el cap)", () => expect(ageFactor(daysAgo(180), NOW)).toBe(1));
});

describe("volumeFactor", () => {
  test("0 volumen → 0", () => expect(volumeFactor(0)).toBe(0));
  test("volumen negativo → 0 (clamp)", () => expect(volumeFactor(-100)).toBe(0));
  test("9999 USDC → log10(10000)/4 = 1 (cap)", () => expect(volumeFactor(9999)).toBeCloseTo(1, 5));
  test("99 USDC → log10(100)/4 = 0.5", () => expect(volumeFactor(99)).toBeCloseTo(0.5, 5));
});

describe("kybFactor", () => {
  test("verified → 1.0", () => expect(kybFactor("verified")).toBe(1.0));
  test("pending → 0.3", () => expect(kybFactor("pending")).toBe(0.3));
  test("none → 0", () => expect(kybFactor("none")).toBe(0));
});

describe("claimsFactor", () => {
  test("sin pagos → 0 (sin historial, sin señal)", () => expect(claimsFactor(0, 0)).toBe(0));
  test("sin disputas → 1", () => expect(claimsFactor(0, 100)).toBe(1));
  test("mitad de pagos disputados → 0.5", () => expect(claimsFactor(5, 10)).toBe(0.5));
  test("todos los pagos disputados → 0", () => expect(claimsFactor(10, 10)).toBe(0));
  test("más disputas que pagos (dato inconsistente) → clamp a 0", () =>
    expect(claimsFactor(15, 10)).toBe(0));
});

describe("recencyFactor", () => {
  test("sin pagos nunca → 0", () => expect(recencyFactor(null, NOW)).toBe(0));
  test("pago hace 1 día → 1.0", () => expect(recencyFactor(daysAgo(1), NOW)).toBe(1.0));
  test("pago hace exactamente 7 días → 1.0 (límite inclusive)", () =>
    expect(recencyFactor(daysAgo(7), NOW)).toBe(1.0));
  test("pago hace 8 días → 0.5", () => expect(recencyFactor(daysAgo(8), NOW)).toBe(0.5));
  test("pago hace exactamente 30 días → 0.5 (límite inclusive)", () =>
    expect(recencyFactor(daysAgo(30), NOW)).toBe(0.5));
  test("pago hace 31 días → 0", () => expect(recencyFactor(daysAgo(31), NOW)).toBe(0));
});

describe("availabilityFactor", () => {
  test("sin datos de probes → 0", () => expect(availabilityFactor(undefined)).toBe(0));
  test("probeCount 0 → 0 (sin evidencia)", () =>
    expect(availabilityFactor({ uptimeRatio: 1, challengeMismatchCount: 0, probeCount: 0 })).toBe(
      0,
    ));
  test("uptime 0.75 sin mismatches → 0.75", () =>
    expect(
      availabilityFactor({ uptimeRatio: 0.75, challengeMismatchCount: 0, probeCount: 4 }),
    ).toBe(0.75));
  test("uptime fuera de rango → clamp", () => {
    expect(availabilityFactor({ uptimeRatio: 1.5, challengeMismatchCount: 0, probeCount: 1 })).toBe(
      1,
    );
    expect(
      availabilityFactor({ uptimeRatio: -0.2, challengeMismatchCount: 0, probeCount: 1 }),
    ).toBe(0);
  });
  test("challenge mismatch es penalización dura: availability = 0 aunque uptime sea alto", () =>
    expect(availabilityFactor({ uptimeRatio: 1, challengeMismatchCount: 1, probeCount: 10 })).toBe(
      0,
    ));
});

describe("challengeMismatchPenalty", () => {
  test("sin mismatch → 0", () =>
    expect(
      challengeMismatchPenalty({ uptimeRatio: 1, challengeMismatchCount: 0, probeCount: 1 }),
    ).toBe(0));
  test("con mismatch → penalización fija", () =>
    expect(
      challengeMismatchPenalty({ uptimeRatio: 1, challengeMismatchCount: 2, probeCount: 2 }),
    ).toBe(CHALLENGE_MISMATCH_PENALTY));
  test("sin availability → 0", () => expect(challengeMismatchPenalty(undefined)).toBe(0));
});

describe("weights", () => {
  test("los pesos suman 1 e incluyen availability", () => {
    const sum = Object.values(TRUST_SCORE_WEIGHTS).reduce((acc, weight) => acc + weight, 0);
    expect(sum).toBeCloseTo(1, 10);
    expect(TRUST_SCORE_WEIGHTS.availability).toBe(0.1);
  });
});

describe("computeTrustScore", () => {
  test("provider nuevo, sin volumen, sin KYB, sin pagos → score bajo", () => {
    const result = computeTrustScore({
      registeredAt: NOW,
      volume30dUsdc: 0,
      kybStatus: "none",
      disputeCount: 0,
      paymentCount: 0,
      lastPaymentAt: null,
      now: NOW,
    });
    expect(result.score).toBe(0);
    expect(result.components.availability).toBe(0);
  });

  test("provider ideal: viejo, alto volumen, KYB verified, sin disputas, activo hoy, disponible → score alto", () => {
    const result = computeTrustScore({
      registeredAt: daysAgo(365),
      volume30dUsdc: 100_000,
      kybStatus: "verified",
      disputeCount: 0,
      paymentCount: 500,
      lastPaymentAt: daysAgo(0),
      availability: { uptimeRatio: 1, challengeMismatchCount: 0, probeCount: 20 },
      now: NOW,
    });
    expect(result.score).toBe(100);
    expect(result.challengeMismatchPenalty).toBe(0);
  });

  test("provider ideal sin probes de disponibilidad pierde solo el peso de availability", () => {
    const result = computeTrustScore({
      registeredAt: daysAgo(365),
      volume30dUsdc: 100_000,
      kybStatus: "verified",
      disputeCount: 0,
      paymentCount: 500,
      lastPaymentAt: daysAgo(0),
      now: NOW,
    });
    expect(result.score).toBe(90);
    expect(result.components.availability).toBe(0);
  });

  test("componentes y pesos quedan persistidos en el resultado para auditabilidad", () => {
    const result = computeTrustScore({
      registeredAt: daysAgo(45),
      volume30dUsdc: 99,
      kybStatus: "pending",
      disputeCount: 1,
      paymentCount: 10,
      lastPaymentAt: daysAgo(8),
      availability: { uptimeRatio: 1, challengeMismatchCount: 0, probeCount: 5 },
      now: NOW,
    });
    expect(result.components.age).toBeCloseTo(0.5, 5);
    expect(result.components.volume).toBeCloseTo(0.5, 5);
    expect(result.components.kyb).toBe(0.3);
    expect(result.components.claims).toBe(0.9);
    expect(result.components.recency).toBe(0.5);
    expect(result.components.availability).toBe(1);
    expect(result.weights.volume).toBe(0.25);
    expect(result.weights.availability).toBe(0.1);
    // 100 * (0.15*0.5 + 0.25*0.5 + 0.25*0.3 + 0.15*0.9 + 0.10*0.5 + 0.10*1) = 56
    expect(result.score).toBe(56);
  });

  test("challenge mismatch anula availability y aplica penalización dura", () => {
    const result = computeTrustScore({
      registeredAt: daysAgo(365),
      volume30dUsdc: 100_000,
      kybStatus: "verified",
      disputeCount: 0,
      paymentCount: 500,
      lastPaymentAt: daysAgo(0),
      availability: { uptimeRatio: 1, challengeMismatchCount: 1, probeCount: 20 },
      now: NOW,
    });
    expect(result.components.availability).toBe(0);
    expect(result.challengeMismatchPenalty).toBe(CHALLENGE_MISMATCH_PENALTY);
    // 100 * (0.90 - 0.50) = 40
    expect(result.score).toBe(40);
  });

  test("score siempre es un entero entre 0 y 100", () => {
    const result = computeTrustScore({
      registeredAt: daysAgo(10),
      volume30dUsdc: 3,
      kybStatus: "none",
      disputeCount: 2,
      paymentCount: 4,
      lastPaymentAt: daysAgo(40),
      availability: { uptimeRatio: 0.3, challengeMismatchCount: 0, probeCount: 10 },
      now: NOW,
    });
    expect(Number.isInteger(result.score)).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
  });
});

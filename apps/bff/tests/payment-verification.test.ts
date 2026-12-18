import { describe, expect, test } from "bun:test";
import { computeTrustScore } from "intelligence";
import {
  USDC_ISSUERS,
  createCachedVerifier,
  isMatchingUsdcPayment,
  summarizeVerifiedPayments,
  type PaymentRow,
  type PaymentVerifier,
} from "../src/data/payment-verification";

const NOW = new Date("2026-06-30T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
const owner = "GOWNER123";

const fakeLogs: PaymentRow[] = [
  { txHash: "deadbeef01", payerAccount: "GFAKE1", amountUsdc: 5000, paidAt: daysAgo(0) },
  { txHash: "deadbeef02", payerAccount: "GFAKE2", amountUsdc: 9000, paidAt: daysAgo(1) },
];

const rejectAll: PaymentVerifier = async () => false;

describe("isMatchingUsdcPayment", () => {
  const issuer = USDC_ISSUERS.testnet;
  const op = { type: "payment", to: owner, amount: "1.5000000", assetCode: "USDC", assetIssuer: issuer };

  test("acepta un pago USDC exitoso al owner por el monto exacto", () => {
    expect(isMatchingUsdcPayment({ successful: true, operations: [op] }, { destination: owner, amountUsdc: 1.5 }, issuer)).toBe(true);
  });

  test("rechaza tx fallida, monto distinto, otro destino u otro asset", () => {
    const expected = { destination: owner, amountUsdc: 1.5 };
    expect(isMatchingUsdcPayment({ successful: false, operations: [op] }, expected, issuer)).toBe(false);
    expect(isMatchingUsdcPayment({ successful: true, operations: [{ ...op, amount: "0.5" }] }, expected, issuer)).toBe(false);
    expect(isMatchingUsdcPayment({ successful: true, operations: [{ ...op, to: "GOTHER" }] }, expected, issuer)).toBe(false);
    expect(isMatchingUsdcPayment({ successful: true, operations: [{ ...op, assetCode: "XLM", assetIssuer: undefined }] }, expected, issuer)).toBe(false);
    expect(isMatchingUsdcPayment({ successful: true, operations: [{ ...op, assetIssuer: "GFAKEISSUER" }] }, expected, issuer)).toBe(false);
  });
});

describe("summarizeVerifiedPayments", () => {
  test("registros falsos de log_payment no cambian las estadísticas ni el Trust Score", async () => {
    const statsFake = await summarizeVerifiedPayments(fakeLogs, owner, rejectAll, NOW);
    const statsNone = await summarizeVerifiedPayments([], owner, rejectAll, NOW);
    expect(statsFake).toEqual(statsNone);
    expect(statsFake).toEqual({
      volume30dUsdc: 0,
      paymentCount30d: 0,
      uniquePayers30d: 0,
      lastPaymentAt: null,
      paymentCountLifetime: 0,
    });

    const input = {
      registeredAt: new Date(daysAgo(120)),
      kybStatus: "verified" as const,
      disputeCount: 0,
      now: NOW,
    };
    const scoreFake = computeTrustScore({ ...input, volume30dUsdc: statsFake.volume30dUsdc, paymentCount: statsFake.paymentCountLifetime, lastPaymentAt: null });
    const scoreNone = computeTrustScore({ ...input, volume30dUsdc: statsNone.volume30dUsdc, paymentCount: statsNone.paymentCountLifetime, lastPaymentAt: null });
    expect(scoreFake.score).toBe(scoreNone.score);
  });

  test("solo los pagos verificados suman volumen, conteo, payers y recencia", async () => {
    const rows: PaymentRow[] = [
      { txHash: "real1", payerAccount: "GPAYER1", amountUsdc: 10, paidAt: daysAgo(0) },
      { txHash: "fake1", payerAccount: "GFAKE", amountUsdc: 5000, paidAt: daysAgo(0) },
      { txHash: "real2", payerAccount: "GPAYER2", amountUsdc: 5, paidAt: daysAgo(10) },
      { txHash: "old", payerAccount: "GPAYER1", amountUsdc: 7, paidAt: daysAgo(45) },
    ];
    const verifier: PaymentVerifier = async (txHash) => txHash.startsWith("real") || txHash === "old";
    const stats = await summarizeVerifiedPayments(rows, owner, verifier, NOW);
    expect(stats.volume30dUsdc).toBe(15);
    expect(stats.paymentCount30d).toBe(2);
    expect(stats.uniquePayers30d).toBe(2);
    expect(stats.paymentCountLifetime).toBe(3);
    expect(stats.lastPaymentAt).toBe(daysAgo(0));
  });

  test("traslada destination y monto a cada verificador", async () => {
    const calls: Array<[string, string, number]> = [];
    const verifier: PaymentVerifier = async (txHash, expected) => {
      calls.push([txHash, expected.destination, expected.amountUsdc]);
      return true;
    };
    await summarizeVerifiedPayments([fakeLogs[0]], owner, verifier, NOW);
    expect(calls).toEqual([["deadbeef01", owner, 5000]]);
  });
});

describe("createCachedVerifier", () => {
  test("reutiliza el resultado para el mismo tx_hash, owner y monto", async () => {
    let calls = 0;
    const cached = createCachedVerifier(async () => {
      calls += 1;
      return true;
    }, 60_000, () => 1_000);
    const expected = { destination: owner, amountUsdc: 3 };
    expect(await cached("tx1", expected)).toBe(true);
    expect(await cached("tx1", expected)).toBe(true);
    expect(calls).toBe(1);
    expect(await cached("tx1", { destination: owner, amountUsdc: 4 })).toBe(true);
    expect(calls).toBe(2);
  });
});

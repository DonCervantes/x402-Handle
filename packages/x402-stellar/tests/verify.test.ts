// packages/x402-stellar/tests/verify.test.ts
//
// Unit tests for verify.ts — fix #189
// Covers: toStroops, stroopsToDecimal, verifyUsdcPayment
// All Horizon calls are mocked via jest-compatible Bun mocking.

import { describe, expect, mock, test } from "bun:test";
import { toStroops, stroopsToDecimal, verifyUsdcPayment } from "../src/verify";
import type { VerifyOpts } from "../src/verify";

// ─────────────────────────────────────────────────────────────────────────────
// toStroops — unit tests
// ─────────────────────────────────────────────────────────────────────────────

describe("toStroops", () => {
  test("converts integer amounts", () => {
    expect(toStroops("1")).toBe(10_000_000n);
    expect(toStroops("10")).toBe(100_000_000n);
  });

  test("converts 7-decimal amounts exactly", () => {
    expect(toStroops("0.0000001")).toBe(1n);       // 1 stroop
    expect(toStroops("0.005")).toBe(50_000n);
    expect(toStroops("1.0000000")).toBe(10_000_000n);
    expect(toStroops("123.4567890")).toBe(1_234_567_890n);
  });

  test("pads short fractional parts correctly", () => {
    expect(toStroops("0.1")).toBe(1_000_000n);
    expect(toStroops("0.01")).toBe(100_000n);
    expect(toStroops("0.001")).toBe(10_000n);
  });

  test("rejects more than 7 decimal places", () => {
    expect(() => toStroops("0.00000001")).toThrow(RangeError);
    expect(() => toStroops("1.12345678")).toThrow(RangeError);
  });

  test("rejects scientific notation", () => {
    expect(() => toStroops("1e-3")).toThrow(RangeError);
    expect(() => toStroops("1E7")).toThrow(RangeError);
    expect(() => toStroops("2.5e2")).toThrow(RangeError);
  });

  test("rejects negative values", () => {
    expect(() => toStroops("-0.005")).toThrow(RangeError);
    expect(() => toStroops("-1")).toThrow(RangeError);
  });

  test("rejects empty string and whitespace", () => {
    expect(() => toStroops("")).toThrow(RangeError);
    expect(() => toStroops(" 1")).toThrow(RangeError);
    expect(() => toStroops("1 ")).toThrow(RangeError);
  });

  test("rejects non-numeric strings", () => {
    expect(() => toStroops("abc")).toThrow(RangeError);
    expect(() => toStroops("0x10")).toThrow(RangeError);
  });

  test("rejects explicit plus sign", () => {
    expect(() => toStroops("+1")).toThrow(RangeError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// stroopsToDecimal — unit tests
// ─────────────────────────────────────────────────────────────────────────────

describe("stroopsToDecimal", () => {
  test("round-trips toStroops → stroopsToDecimal", () => {
    const cases = ["0.0000001", "0.005", "1.0000000", "100.0000000"];
    for (const c of cases) {
      expect(stroopsToDecimal(toStroops(c))).toBe(c.padEnd(c.indexOf(".") + 8, "0").slice(0, c.indexOf(".") + 8));
    }
  });

  test("1 stroop renders as 0.0000001", () => {
    expect(stroopsToDecimal(1n)).toBe("0.0000001");
  });

  test("0 stroops renders as 0.0000000", () => {
    expect(stroopsToDecimal(0n)).toBe("0.0000000");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Horizon fixture helpers
// ─────────────────────────────────────────────────────────────────────────────

const DEST = "GDEST111111111111111111111111111111111111111111111111111111";
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"; // testnet
const PAYER = "GPAYER11111111111111111111111111111111111111111111111111111";
const TX_HASH = "aabbcc";

/** Build a minimal Horizon transaction object. */
function makeTx(overrides: Record<string, unknown> = {}) {
  return {
    successful: true,
    memo_type: "text",
    memo: "pay-abc123",
    source_account: PAYER,
    ...overrides,
  };
}

/** Build a Horizon payment operation object. */
function makePaymentOp(overrides: Record<string, unknown> = {}) {
  return {
    id: "op1",
    type: "payment",
    from: PAYER,
    to: DEST,
    asset_type: "credit_alphanum4",
    asset_code: "USDC",
    asset_issuer: ISSUER,
    amount: "0.0050000",
    ...overrides,
  };
}

/** Build a Horizon path_payment_strict_send operation object. */
function makePathSendOp(overrides: Record<string, unknown> = {}) {
  return {
    id: "op2",
    type: "path_payment_strict_send",
    from: PAYER,
    to: DEST,
    asset_type: "credit_alphanum4",
    asset_code: "USDC",
    asset_issuer: ISSUER,
    amount: "0.0050000",          // actual received — always used
    destination_min: "0.0040000", // minimum guarantee — NOT used for verification
    ...overrides,
  };
}

/** Build a Horizon path_payment_strict_receive operation object. */
function makePathReceiveOp(overrides: Record<string, unknown> = {}) {
  return {
    id: "op3",
    type: "path_payment_strict_receive",
    from: PAYER,
    to: DEST,
    asset_type: "credit_alphanum4",
    asset_code: "USDC",
    asset_issuer: ISSUER,
    amount: "0.0050000",
    ...overrides,
  };
}

const DEFAULT_OPTS: VerifyOpts = {
  txHash: TX_HASH,
  expected: {
    destination: DEST,
    amountUsdc: "0.005",
    memo: "pay-abc123",
    network: "testnet",
  },
};

/**
 * Mock the Horizon.Server constructor so that:
 *   server.transactions().transaction(hash).call() → txData
 *   server.operations().forTransaction(hash).call() → { records: ops }
 */
function mockHorizon(txData: any, ops: any[]) {
  const mockServer = {
    transactions: () => ({
      transaction: (_hash: string) => ({
        call: async () => txData,
      }),
    }),
    operations: () => ({
      forTransaction: (_hash: string) => ({
        call: async () => ({ records: ops }),
      }),
    }),
  };

  // Patch the module-level Horizon import used by verify.ts.
  // Because Bun resolves the same module instance we import here, we can
  // monkey-patch the prototype after importing the live module.
  const { Horizon } = require("@stellar/stellar-sdk");
  const original = Horizon.Server;
  Horizon.Server = function () { return mockServer; };
  return () => { Horizon.Server = original; };
}

// ─────────────────────────────────────────────────────────────────────────────
// verifyUsdcPayment — integration-style tests with mocked Horizon
// ─────────────────────────────────────────────────────────────────────────────

describe("verifyUsdcPayment — happy paths", () => {
  test("accepts an exact payment op", async () => {
    const restore = mockHorizon(makeTx(), [makePaymentOp()]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.payer).toBe(PAYER);
        expect(result.txSourceAccount).toBe(PAYER);
        expect(result.memo).toBe("pay-abc123");
      }
    } finally { restore(); }
  });

  test("accepts an overpayment", async () => {
    const restore = mockHorizon(makeTx(), [makePaymentOp({ amount: "0.0100000" })]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(true);
    } finally { restore(); }
  });

  test("accepts path_payment_strict_send using `amount` (not destination_min)", async () => {
    // destination_min is 0.004 (would underpay), but actual `amount` is 0.005 — must pass.
    const restore = mockHorizon(makeTx(), [
      makePathSendOp({ amount: "0.0050000", destination_min: "0.0040000" }),
    ]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(true);
    } finally { restore(); }
  });

  test("accepts path_payment_strict_receive", async () => {
    const restore = mockHorizon(makeTx(), [makePathReceiveOp()]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(true);
    } finally { restore(); }
  });

  test("sums multiple qualifying ops (multi-op tx)", async () => {
    // Two ops each paying 0.0025 → total 0.005.
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ id: "op1", amount: "0.0025000" }),
      makePaymentOp({ id: "op2", amount: "0.0025000" }),
    ]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(true);
    } finally { restore(); }
  });
});

describe("verifyUsdcPayment — underpayment", () => {
  test("rejects underpayment by 1 stroop", async () => {
    // 0.005 expected = 50_000 stroops; 0.0049999 = 49_999 stroops.
    const restore = mockHorizon(makeTx(), [makePaymentOp({ amount: "0.0049999" })]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("underpayment");
        expect(result.detail).toContain("49999");
      }
    } finally { restore(); }
  });

  test("rejects multi-op tx that sums to less than expected", async () => {
    // Two ops at 0.002 each = 0.004 < 0.005.
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ id: "op1", amount: "0.0020000" }),
      makePaymentOp({ id: "op2", amount: "0.0020000" }),
    ]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("underpayment");
    } finally { restore(); }
  });
});

describe("verifyUsdcPayment — asset checks", () => {
  test("rejects XLM payment", async () => {
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ asset_type: "native", asset_code: undefined, asset_issuer: undefined }),
    ]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      // No qualifying ops → no-op error
      if (!result.ok) expect(["horizon_error", "underpayment"]).toContain(result.reason);
    } finally { restore(); }
  });

  test("rejects wrong issuer", async () => {
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ asset_issuer: "GWRONGISSUER111111111111111111111111111111111111111111111" }),
    ]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(["horizon_error", "underpayment"]).toContain(result.reason);
    } finally { restore(); }
  });

  test("rejects non-USDC stablecoin", async () => {
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ asset_code: "EURC" }),
    ]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
    } finally { restore(); }
  });
});

describe("verifyUsdcPayment — destination checks", () => {
  test("rejects payment to wrong destination", async () => {
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ to: "GWRONG1111111111111111111111111111111111111111111111111111" }),
    ]);
    try {
      const result = await verifyUsdcPayment({ ...DEFAULT_OPTS, rejectExtraDestinations: true });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("destination_mismatch");
    } finally { restore(); }
  });

  test("allows send to USDC issuer (burn/redeem path) alongside destination op", async () => {
    // A tiny 0.0000001 op to the issuer is an allowed pattern (redeem path).
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ id: "op1" }),
      makePaymentOp({ id: "op2", to: ISSUER, amount: "0.0000001" }),
    ]);
    try {
      const result = await verifyUsdcPayment({ ...DEFAULT_OPTS, rejectExtraDestinations: true });
      expect(result.ok).toBe(true);
    } finally { restore(); }
  });

  test("rejectExtraDestinations=false ignores stray payment ops", async () => {
    const restore = mockHorizon(makeTx(), [
      makePaymentOp({ id: "op1" }),
      makePaymentOp({ id: "op2", to: "GSTRAY111111111111111111111111111111111111111111111111111", amount: "0.001" }),
    ]);
    try {
      const result = await verifyUsdcPayment({ ...DEFAULT_OPTS, rejectExtraDestinations: false });
      expect(result.ok).toBe(true);
    } finally { restore(); }
  });
});

describe("verifyUsdcPayment — memo / tx-level checks", () => {
  test("rejects wrong memo", async () => {
    const restore = mockHorizon(makeTx({ memo: "wrong-memo" }), [makePaymentOp()]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("memo_mismatch");
    } finally { restore(); }
  });

  test("rejects non-text memo type", async () => {
    const restore = mockHorizon(makeTx({ memo_type: "hash", memo: "pay-abc123" }), [makePaymentOp()]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("memo_mismatch");
    } finally { restore(); }
  });

  test("rejects failed transaction", async () => {
    const restore = mockHorizon(makeTx({ successful: false }), [makePaymentOp()]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("tx_failed");
    } finally { restore(); }
  });

  test("records txSourceAccount separately from op.from", async () => {
    // Sponsored tx: source_account is the sponsor, op.from is the user.
    const sponsor = "GSPONSOR1111111111111111111111111111111111111111111111111";
    const restore = mockHorizon(makeTx({ source_account: sponsor }), [makePaymentOp({ from: PAYER })]);
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.payer).toBe(PAYER);
        expect(result.txSourceAccount).toBe(sponsor);
      }
    } finally { restore(); }
  });
});

describe("verifyUsdcPayment — Horizon errors", () => {
  test("returns tx_not_found on 404", async () => {
    const { Horizon } = require("@stellar/stellar-sdk");
    const original = Horizon.Server;
    Horizon.Server = function () {
      return {
        transactions: () => ({
          transaction: () => ({
            call: async () => { throw { response: { status: 404 } }; },
          }),
        }),
        operations: () => ({ forTransaction: () => ({ call: async () => ({ records: [] }) }) }),
      };
    };
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("tx_not_found");
    } finally { Horizon.Server = original; }
  });

  test("returns horizon_error on network failure", async () => {
    const { Horizon } = require("@stellar/stellar-sdk");
    const original = Horizon.Server;
    Horizon.Server = function () {
      return {
        transactions: () => ({
          transaction: () => ({
            call: async () => { throw new Error("Network error"); },
          }),
        }),
        operations: () => ({ forTransaction: () => ({ call: async () => ({ records: [] }) }) }),
      };
    };
    try {
      const result = await verifyUsdcPayment(DEFAULT_OPTS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("horizon_error");
        expect(result.detail).toContain("Network error");
      }
    } finally { Horizon.Server = original; }
  });
});

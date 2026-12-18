// packages/x402-stellar/src/verify.ts
//
// On-chain verification of an x402-Stellar payment.
// Queries Horizon (single source of truth) and validates every field
// against the expected challenge.
//
// Fix #189: BigInt stroops + validate every payment op.

import { Horizon } from "@stellar/stellar-sdk";
import type { VerifyResult, X402Challenge } from "./types";

const HORIZON_URLS = {
  testnet: "https://horizon-testnet.stellar.org",
  public:  "https://horizon.stellar.org",
};

const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public:  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

/** One stroop = 1e-7 XLM/USDC on Stellar. */
const STROOPS_PER_UNIT = 10_000_000n;

/**
 * Convert a Stellar amount string (up to 7 decimal places) to stroops as
 * a BigInt.  Rejects:
 *   - scientific notation  (e.g. "1e-3")
 *   - more than 7 decimal places
 *   - negative values
 *   - anything that isn't a plain decimal number
 *
 * @throws {RangeError} if the string cannot be represented exactly.
 */
export function toStroops(str: string): bigint {
  if (typeof str !== "string") {
    throw new RangeError(`toStroops: expected string, got ${typeof str}`);
  }

  // Reject scientific notation, whitespace, and leading sign characters other
  // than an explicit '+' (which we also reject for safety).
  if (/[eE+\s]/.test(str)) {
    throw new RangeError(`toStroops: scientific notation / whitespace not allowed: "${str}"`);
  }

  // Reject negatives explicitly.
  if (str.startsWith("-")) {
    throw new RangeError(`toStroops: negative amounts not allowed: "${str}"`);
  }

  // Must be digits (with an optional single dot somewhere in the middle).
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new RangeError(`toStroops: invalid amount format: "${str}"`);
  }

  const dotIdx = str.indexOf(".");
  if (dotIdx === -1) {
    // Integer — multiply by 10^7.
    return BigInt(str) * STROOPS_PER_UNIT;
  }

  const intPart = str.slice(0, dotIdx);
  const fracPart = str.slice(dotIdx + 1);

  if (fracPart.length > 7) {
    throw new RangeError(
      `toStroops: more than 7 decimal places not representable in stroops: "${str}"`,
    );
  }

  // Pad to exactly 7 decimal digits.
  const fracPadded = fracPart.padEnd(7, "0");
  return BigInt(intPart) * STROOPS_PER_UNIT + BigInt(fracPadded);
}

export interface VerifyOpts {
  txHash: string;
  expected: {
    destination: string;
    amountUsdc: string;         // "0.005"
    memo: string;
    network: "testnet" | "public";
    usdcIssuer?: string;        // optional override
  };
  horizonUrl?: string;          // optional override
  /**
   * When true (default), reject the transaction if it contains payment
   * operations whose destination is neither `expected.destination` nor the
   * USDC issuer (burn address).  Set to false only in contexts where
   * multi-recipient fan-out is intentional.
   */
  rejectExtraDestinations?: boolean;
}

/**
 * Returns { ok: true, ... } if and only if:
 *   - the tx exists in Horizon
 *   - it succeeded
 *   - its memo matches the challenge
 *   - the SUM of qualifying USDC payment ops to `expected.destination` ≥ expected amount (in stroops)
 *   - no payment op goes to an unexpected destination (unless rejectExtraDestinations === false)
 *   - path_payment_strict_send: uses `amount` (actual received) not `destination_min`
 *   - path_payment_strict_receive: uses `amount` (actual received)
 *
 * Records tx.source_account for auditability.
 *
 * NEVER trusts the client: everything is validated against Horizon.
 */
export async function verifyUsdcPayment(opts: VerifyOpts): Promise<VerifyResult> {
  const horizonUrl = opts.horizonUrl ?? HORIZON_URLS[opts.expected.network];
  const expectedIssuer = opts.expected.usdcIssuer ?? USDC_ISSUERS[opts.expected.network];
  const rejectExtras = opts.rejectExtraDestinations !== false; // default true
  const server = new Horizon.Server(horizonUrl);

  // ── 1. Fetch transaction ──────────────────────────────────────────────────
  let tx: any;
  try {
    tx = await server.transactions().transaction(opts.txHash).call();
  } catch (err: any) {
    if (err?.response?.status === 404) {
      return { ok: false, reason: "tx_not_found" };
    }
    return { ok: false, reason: "horizon_error", detail: String(err?.message ?? err) };
  }

  if (!tx.successful) {
    return { ok: false, reason: "tx_failed" };
  }

  // Record the tx-level source account for auditability (see issue #189).
  const txSourceAccount: string = tx.source_account;

  // ── 2. Memo ───────────────────────────────────────────────────────────────
  // Horizon returns memo_type ("text" | "id" | "hash" | "return" | "none").
  // x402 uses memo_type === "text".
  if (tx.memo_type !== "text" || tx.memo !== opts.expected.memo) {
    return {
      ok: false,
      reason: "memo_mismatch",
      detail: `expected memo "${opts.expected.memo}", got "${tx.memo}" (type=${tx.memo_type})`,
    };
  }

  // ── 3. Operations ─────────────────────────────────────────────────────────
  let opsPage: any;
  try {
    opsPage = await server.operations().forTransaction(opts.txHash).call();
  } catch (err: any) {
    return { ok: false, reason: "horizon_error", detail: String(err?.message ?? err) };
  }

  const records: any[] = opsPage.records ?? [];

  /**
   * Determine the USDC amount credited to `destination` for a single op.
   *
   * - payment: straightforward — `amount` is the credited amount.
   * - path_payment_strict_send: `amount` is the actual received amount;
   *   `destination_min` is only the minimum guarantee (not what was received).
   * - path_payment_strict_receive: `amount` is the requested (and received) amount.
   * - anything else: not a crediting operation.
   *
   * Returns null if the op does not credit USDC to `destination`.
   */
  function matchingStroops(op: any): bigint | null {
    const isPaymentType =
      op.type === "payment" ||
      op.type === "path_payment_strict_send" ||
      op.type === "path_payment_strict_receive";

    if (!isPaymentType) return null;

    // Must go to the expected destination.
    if (op.to !== opts.expected.destination) return null;

    // Must be a non-native USDC asset with the correct issuer.
    if (op.asset_type === "native") return null;
    if (op.asset_code !== "USDC" || op.asset_issuer !== expectedIssuer) return null;

    // `amount` is always the actual credited amount for all three op types.
    return toStroops(op.amount);
  }

  // ── 4. Reject unexpected destinations ────────────────────────────────────
  if (rejectExtras) {
    for (const op of records) {
      const isPaymentType =
        op.type === "payment" ||
        op.type === "path_payment_strict_send" ||
        op.type === "path_payment_strict_receive";

      if (!isPaymentType) continue;

      // Allow sends to the expected destination or to the issuer (burn/redeem).
      const allowedDest =
        op.to === opts.expected.destination || op.to === expectedIssuer;

      if (!allowedDest) {
        return {
          ok: false,
          reason: "destination_mismatch",
          detail: `op ${op.id} sends to unexpected destination ${op.to}`,
        };
      }
    }
  }

  // ── 5. Sum qualifying ops in stroops ──────────────────────────────────────
  let totalStroops = 0n;
  let firstPayer: string | undefined;

  for (const op of records) {
    const stroops = matchingStroops(op);
    if (stroops === null) continue;
    totalStroops += stroops;
    if (firstPayer === undefined) firstPayer = op.from;
  }

  if (totalStroops === 0n) {
    return { ok: false, reason: "horizon_error", detail: "no qualifying USDC payment operation found" };
  }

  // ── 6. Amount check in stroops (BigInt — no float rounding) ──────────────
  let expectedStroops: bigint;
  try {
    expectedStroops = toStroops(opts.expected.amountUsdc);
  } catch (e: any) {
    return { ok: false, reason: "horizon_error", detail: `invalid expected amount: ${e.message}` };
  }

  if (totalStroops < expectedStroops) {
    // Format back to decimal for the detail message.
    const received = stroopsToDecimal(totalStroops);
    return {
      ok: false,
      reason: "underpayment",
      detail: `expected ${opts.expected.amountUsdc} USDC (${expectedStroops} stroops), got ${received} (${totalStroops} stroops)`,
    };
  }

  return {
    ok: true,
    payer: firstPayer ?? txSourceAccount,
    amount: stroopsToDecimal(totalStroops),
    txHash: opts.txHash,
    memo: tx.memo,
    // Additional audit field: tx-level source account (may differ from op.from in sponsored txs).
    txSourceAccount,
  };
}

/**
 * Convert stroops back to a decimal USDC string with exactly 7 decimal places.
 * Exported for use in display / audit code.
 */
export function stroopsToDecimal(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const intPart = abs / STROOPS_PER_UNIT;
  const fracPart = abs % STROOPS_PER_UNIT;
  const frac = fracPart.toString().padStart(7, "0");
  return `${negative ? "-" : ""}${intPart}.${frac}`;
}

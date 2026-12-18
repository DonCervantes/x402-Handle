// packages/x402-stellar/src/server.ts
//
// Hono-style middleware for x402-Stellar payments.
//
// Fix #187: challenges are now stored server-side and verified against the
// store on every payment attempt.  The query-string memo fallback has been
// removed — the client-supplied memo is only a lookup key into the store.
//
// Usage:
//   import { x402Stellar } from "@flovia/x402-stellar";
//   app.use("/api/*", x402Stellar({ destination, amountUsdc, network }));

import type { Context, MiddlewareHandler } from "hono";
import { randomUUID } from "node:crypto";

import {
  X402_VERSION,
  type X402Challenge,
  type X402ServerConfig,
} from "./types";
import { verifyUsdcPayment } from "./verify";
import { defaultReplayCache, type ReplayCache } from "./replay-cache";
import {
  defaultChallengeStore,
  type ChallengeStore,
  type StoredChallenge,
} from "./challenge-store";

const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public:  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

/**
 * Generate a unique, Stellar-safe memo for a challenge.
 * Format: "fl-<10hex>" → 13 chars, well within Stellar's 28-byte limit.
 */
function newMemo(): string {
  return "fl-" + randomUUID().replace(/-/g, "").slice(0, 10);
}

export interface X402StellarMiddlewareOpts extends X402ServerConfig {
  replayCache?: ReplayCache;
  /**
   * Pluggable challenge store.  Defaults to an in-memory store suitable for
   * single-process deployments.  For multi-instance deployments provide a
   * Redis- or DB-backed implementation of ChallengeStore.
   */
  challengeStore?: ChallengeStore;
}

export function x402Stellar(opts: X402StellarMiddlewareOpts): MiddlewareHandler {
  const cache = opts.replayCache ?? defaultReplayCache;
  const store = opts.challengeStore ?? defaultChallengeStore;
  const ttl = opts.challengeTtlSec ?? 300;
  const issuer = opts.usdcIssuer ?? USDC_ISSUERS[opts.network];

  return async (c: Context, next) => {
    // If a path pattern is configured and this path doesn't match, let it through.
    if (opts.pathPattern && !opts.pathPattern.test(c.req.path)) {
      return next();
    }

    const paymentHeader = c.req.header("X-PAYMENT");

    // ── No payment header: issue a new challenge and store it ────────────────
    if (!paymentHeader) {
      const memo = newMemo();
      const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

      const challenge: X402Challenge = {
        version: X402_VERSION,
        network: opts.network,
        asset: { code: "USDC", issuer },
        amount: opts.amountUsdc,
        destination: opts.destination,
        memo,
        expires_at: expiresAt,
      };

      // Store the challenge server-side so we can validate it on redemption.
      const stored: StoredChallenge = {
        memo,
        amount: opts.amountUsdc,
        destination: opts.destination,
        resource: c.req.path,
        expires_at: expiresAt,
        consumed: false,
      };
      store.set(memo, stored);

      c.header("X-PAYMENT-MEMO", memo);
      return c.json(challenge, 402);
    }

    // ── Payment header present: parse txHash and memo ────────────────────────
    // Expected format: "X-PAYMENT: <tx_hash>;memo=<memo>"
    // The memo is a lookup key only — we validate everything from the store.
    let txHash = paymentHeader.trim();
    let clientMemo: string | undefined;

    if (paymentHeader.includes(";")) {
      const parts = paymentHeader.split(";").map((s) => s.trim());
      txHash = parts[0];
      for (const p of parts.slice(1)) {
        const eqIdx = p.indexOf("=");
        if (eqIdx !== -1 && p.slice(0, eqIdx) === "memo") {
          clientMemo = p.slice(eqIdx + 1);
        }
      }
    }

    // The query-string fallback has been removed (issue #187).
    // If the client did not supply a memo we cannot look up the challenge.
    if (!clientMemo) {
      return c.json(
        { error: "missing_memo", detail: "X-PAYMENT header must include ;memo=<challenge_memo>" },
        402,
      );
    }

    // ── Challenge store lookup ───────────────────────────────────────────────
    const stored = store.get(clientMemo);

    if (!stored) {
      // get() returns undefined for unknown memos AND for lazily-purged expired ones.
      return c.json(
        { error: "challenge_expired", detail: "Unknown or expired challenge memo. Request a new challenge." },
        402,
      );
    }

    // Double-check expiry (get() purges lazily but we also check explicitly).
    if (Date.now() > new Date(stored.expires_at).getTime()) {
      return c.json(
        { error: "challenge_expired", detail: "Challenge has expired. Request a new challenge." },
        402,
      );
    }

    // Reject if already consumed (replay protection at the challenge level,
    // before we even hit Horizon or the tx replay cache).
    if (stored.consumed) {
      return c.json(
        { error: "already_consumed", detail: "This challenge memo has already been redeemed." },
        402,
      );
    }

    // Reject if this challenge was issued for a different resource path.
    if (stored.resource !== c.req.path) {
      return c.json(
        {
          error: "challenge_resource_mismatch",
          detail: `Challenge was issued for "${stored.resource}", not "${c.req.path}".`,
        },
        402,
      );
    }

    // ── Tx-level replay guard ────────────────────────────────────────────────
    if (cache.has(txHash)) {
      return c.json(
        { error: "already_consumed", detail: "This transaction has already been used." },
        402,
      );
    }

    // ── Verify on-chain against Horizon ─────────────────────────────────────
    const result = await verifyUsdcPayment({
      txHash,
      expected: {
        destination: stored.destination,
        amountUsdc: stored.amount,
        memo: stored.memo,       // authoritative memo from the store, not from the client
        network: opts.network,
        usdcIssuer: issuer,
      },
      horizonUrl: opts.horizonUrl,
    });

    if (!result.ok) {
      return c.json({ error: result.reason, detail: result.detail }, 402);
    }

    // ── Payment valid: mark consumed and invoke callback ─────────────────────
    store.consume(clientMemo);
    cache.add(txHash);

    if (opts.onPaymentVerified) {
      try {
        await opts.onPaymentVerified({
          txHash: result.txHash,
          payer: result.payer,
          amount: result.amount,
          memo: result.memo,
        });
      } catch (err) {
        // Log but don't fail the request — the payment was real.
        console.error("[x402-stellar] onPaymentVerified callback error:", err);
      }
    }

    // Attach payment info to the Hono context for downstream handlers.
    c.set("x402Payment" as any, {
      txHash: result.txHash,
      payer: result.payer,
      amount: result.amount,
      memo: result.memo,
    });

    await next();
  };
}

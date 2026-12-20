// code/x402-stellar-middleware/src/core.ts
//
// Framework-agnostic x402-Stellar payment gate (issue #206).
//
// Adapters (Hono, Express, Fastify, Next.js App Router) only translate between
// their host framework's request/response shapes and the plain input/output of
// `createX402Core`. All protocol logic lives here:
//
//   - no X-PAYMENT            → 402 challenge (destination, USDC asset, memo)
//   - X-PAYMENT replay        → 402 already_consumed (atomic replay store)
//   - verification failure    → 402 with the verify reason (reservation released)
//   - verification success    → { kind: "paid", receipt }; the adapter serves
//                               the protected resource and attaches the receipt
//   - path outside pattern    → { kind: "passthrough" }
//
// The replay reservation happens before the Horizon await, so concurrent
// requests with the same tx hash cannot both pass (issue #188).

import { randomUUID } from "node:crypto";

import { X402_VERSION, type X402Challenge, type X402ServerConfig } from "./types";
import { verifyUsdcPayment } from "./verify";
import { createInMemoryReplayStore, type ReplayStore } from "./replay-store";

const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

export const PAYMENT_HEADER = "x-payment";
export const MEMO_HEADER = "x-payment-memo";

/**
 * Genera un memo único por challenge: corto (28 bytes Stellar) y aleatorio.
 * Formato: "fl-<10hex>" → 13 chars, dentro del límite Stellar.
 */
function newMemo(): string {
  return "fl-" + randomUUID().replace(/-/g, "").slice(0, 10);
}

/** What an adapter must extract from the incoming request. */
export interface X402RequestInput {
  /** Request path, used for the optional pathPattern allowlist. */
  path: string;
  /** Raw `X-PAYMENT` header value, when present. */
  paymentHeader?: string;
  /** Optional `memo` query parameter fallback. */
  memoQuery?: string;
}

/** Receipt attached to the request context once a payment is consumed. */
export interface X402PaymentReceipt {
  txHash: string;
  payer: string;
  amount: string;
  memo: string;
}

export type X402Outcome =
  | { kind: "passthrough" }
  | {
      kind: "challenge";
      status: 402;
      headers: Record<string, string>;
      body: X402Challenge;
    }
  | {
      kind: "rejected";
      status: 402;
      headers: Record<string, string>;
      body: { error: string; detail?: string };
    }
  | {
      kind: "store-error";
      status: 500;
      headers: Record<string, string>;
      body: { error: string };
    }
  | { kind: "paid"; receipt: X402PaymentReceipt };

export interface X402CoreOpts extends X402ServerConfig {
  /**
   * Durable replay store. Required in production (see replay-store.ts); the
   * implicit in-memory fallback refuses to start under NODE_ENV=production.
   */
  replayStore?: ReplayStore;
  /** Verifier override, primarily for adapter conformance tests. */
  verifyPayment?: typeof verifyUsdcPayment;
}

/**
 * Builds the framework-agnostic x402 handler. The returned function is pure
 * with respect to the request: same input + store state → same outcome, which
 * is what the shared adapter conformance suite relies on.
 */
export function createX402Core(opts: X402CoreOpts) {
  const store = opts.replayStore ?? createInMemoryReplayStore();
  const verifyPayment = opts.verifyPayment ?? verifyUsdcPayment;
  const ttl = opts.challengeTtlSec ?? 300;
  const issuer = opts.usdcIssuer ?? USDC_ISSUERS[opts.network];

  function challengeBody(memo: string): X402Challenge {
    return {
      version: X402_VERSION,
      network: opts.network,
      asset: { code: "USDC", issuer },
      amount: opts.amountUsdc,
      destination: opts.destination,
      memo,
      expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
    };
  }

  return async function handleX402(input: X402RequestInput): Promise<X402Outcome> {
    // Si hay pathPattern y no matchea, dejar pasar libre
    if (opts.pathPattern && !opts.pathPattern.test(input.path)) {
      return { kind: "passthrough" };
    }

    if (!input.paymentHeader) {
      const memo = newMemo();
      return {
        kind: "challenge",
        status: 402,
        headers: { [MEMO_HEADER]: memo },
        body: challengeBody(memo),
      };
    }

    // ─── Con pago: extraer tx hash y memo esperado ───────────────────
    // El cliente debe enviar: X-PAYMENT: <tx_hash>;memo=<memo>
    // (admitimos también sólo <tx_hash> y validamos memo from Horizon)
    let txHash = input.paymentHeader.trim();
    let expectedMemo: string | undefined;
    if (input.paymentHeader.includes(";")) {
      const parts = input.paymentHeader.split(";").map((s) => s.trim());
      txHash = parts[0];
      for (const p of parts.slice(1)) {
        const [k, v] = p.split("=");
        if (k === "memo") expectedMemo = v;
      }
    }

    // Si el cliente no envió memo, caemos al query param antes de rechazar
    if (!expectedMemo) expectedMemo = input.memoQuery;
    if (!expectedMemo) {
      const memo = newMemo();
      return {
        kind: "rejected",
        status: 402,
        headers: { [MEMO_HEADER]: memo },
        body: { ...challengeBody(memo), error: "missing_memo" },
      };
    }

    // ─── Reserva atómica del hash ANTES de llamar a Horizon ──────────
    // consume() decide quién gana la carrera: exactamente un request por
    // tx hash llega a verificar, sin importar cuántos lleguen en paralelo
    // o desde cuántas instancias. No hay TTL: un hash gastado no vuelve.
    let reserved = false;
    try {
      reserved = await store.consume(txHash);
    } catch (err) {
      console.error("[x402-stellar] replay store consume failed:", err);
      return {
        kind: "store-error",
        status: 500,
        headers: {},
        body: { error: "replay_store_error" },
      };
    }

    if (!reserved) {
      return {
        kind: "rejected",
        status: 402,
        headers: {},
        body: {
          error: "already_consumed",
          detail: "This payment was already used.",
        },
      };
    }

    const result = await verifyPayment({
      txHash,
      expected: {
        destination: opts.destination,
        amountUsdc: opts.amountUsdc,
        memo: expectedMemo,
        network: opts.network,
        usdcIssuer: issuer,
      },
      horizonUrl: opts.horizonUrl,
    });

    if (!result.ok) {
      // La reserva se libera: el pago no se consumió, el cliente puede
      // reintentar con el mismo hash si corrige la causa del rechazo.
      try {
        await store.release(txHash);
      } catch (err) {
        console.error("[x402-stellar] replay store release failed:", err);
      }
      return {
        kind: "rejected",
        status: 402,
        headers: {},
        body: { error: result.reason, detail: result.detail },
      };
    }

    if (opts.onPaymentVerified) {
      try {
        await opts.onPaymentVerified({
          txHash: result.txHash,
          payer: result.payer,
          amount: result.amount,
          memo: result.memo,
        });
      } catch (err) {
        // Loggear pero no fallar el request — el pago ya fue real
        console.error("[x402-stellar] onPaymentVerified callback error:", err);
      }
    }

    return {
      kind: "paid",
      receipt: {
        txHash: result.txHash,
        payer: result.payer,
        amount: result.amount,
        memo: result.memo,
      },
    };
  };
}

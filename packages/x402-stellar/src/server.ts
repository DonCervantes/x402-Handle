// code/x402-stellar-middleware/src/server.ts
//
// Middleware estilo Hono. Si el request no trae X-PAYMENT, responde 402
// con el challenge JSON. Si lo trae, verifica contra Horizon y, si es válido
// y no consumido, pasa al next handler.
//
// Uso:
//   import { x402Stellar } from "@flovia/x402-stellar";
//   app.use("/api/*", x402Stellar({ destination, amountUsdc, network }));

import type { Context, MiddlewareHandler } from "hono";
import { randomUUID } from "node:crypto";

import { X402_VERSION, type X402Challenge, type X402ServerConfig } from "./types";
import { verifyUsdcPayment } from "./verify";
import { createInMemoryReplayStore, type ReplayStore } from "./replay-store";

const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

/**
 * Genera un memo único por challenge: corto (28 bytes Stellar) y aleatorio.
 * Formato: "fl-<10hex>" → 13 chars, dentro del límite Stellar.
 */
function newMemo(): string {
  return "fl-" + randomUUID().replace(/-/g, "").slice(0, 10);
}

export interface X402StellarMiddlewareOpts extends X402ServerConfig {
  /**
   * Replay store used to atomically reserve consumed tx hashes. Production
   * deployments must pass the durable Postgres store; when omitted the
   * middleware falls back to the in-memory store, which refuses to start
   * under NODE_ENV=production.
   */
  replayStore?: ReplayStore;
  /**
   * Verifier override, primarily for tests. Defaults to the Horizon-backed
   * `verifyUsdcPayment`.
   */
  verifyPayment?: typeof verifyUsdcPayment;
}

export function x402Stellar(opts: X402StellarMiddlewareOpts): MiddlewareHandler {
  const store = opts.replayStore ?? createInMemoryReplayStore();
  const verifyPayment = opts.verifyPayment ?? verifyUsdcPayment;
  const ttl = opts.challengeTtlSec ?? 300;
  const issuer = opts.usdcIssuer ?? USDC_ISSUERS[opts.network];

  return async (c: Context, next) => {
    // Si hay pathPattern y no matchea, dejar pasar libre
    if (opts.pathPattern && !opts.pathPattern.test(c.req.path)) {
      return next();
    }

    const paymentHeader = c.req.header("X-PAYMENT");

    // ─── Sin pago: responder 402 con challenge ───────────────────────
    if (!paymentHeader) {
      const memo = newMemo();
      const challenge: X402Challenge = {
        version: X402_VERSION,
        network: opts.network,
        asset: { code: "USDC", issuer },
        amount: opts.amountUsdc,
        destination: opts.destination,
        memo,
        expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      };
      // Header informativo (opcional, no requerido por protocolo)
      c.header("X-PAYMENT-MEMO", memo);
      return c.json(challenge, 402);
    }

    // ─── Con pago: verificar ───────────────────────────────────────
    // El cliente debe enviar: X-PAYMENT: <tx_hash>;memo=<memo>
    // (admitimos también sólo <tx_hash> y validamos memo from Horizon)
    let txHash = paymentHeader.trim();
    let expectedMemo: string | undefined;
    if (paymentHeader.includes(";")) {
      const parts = paymentHeader.split(";").map((s) => s.trim());
      txHash = parts[0];
      for (const p of parts.slice(1)) {
        const [k, v] = p.split("=");
        if (k === "memo") expectedMemo = v;
      }
    }

    // ─── Reserva atómica del hash ANTES de llamar a Horizon ──────────, no podemos verificar sin él.
    // Si el cliente no envió memo, no podemos verificar sin él.
    // Lo recuperamos del request si fue enviado en query param "memo" como fallback,
    // o pedimos que se reenvíe el challenge (regenerar).
    if (!expectedMemo) {
      expectedMemo = c.req.query("memo");
    }
    if (!expectedMemo) {
      // No tenemos contra qué validar el memo → no podemos confirmar el pago
      const memo = newMemo();
      const challenge: X402Challenge = {
        version: X402_VERSION,
        network: opts.network,
        asset: { code: "USDC", issuer },
        amount: opts.amountUsdc,
        destination: opts.destination,
        memo,
        expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      };
      return c.json({ ...challenge, error: "missing_memo" }, 402);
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
      return c.json({ error: "replay_store_error" }, 500);
    }

    if (!reserved) {
      return c.json({ error: "already_consumed", detail: "This payment was already used." }, 402);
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
      return c.json({ error: result.reason, detail: result.detail }, 402);
    }

    // ─── Pago válido: la reserva queda consumida + callback opcional ──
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

    // Adjuntar info del pago al contexto por si el handler quiere usarla
    c.set("x402Payment" as any, {
      txHash: result.txHash,
      payer: result.payer,
      amount: result.amount,
      memo: result.memo,
    });

    await next();
  };
}

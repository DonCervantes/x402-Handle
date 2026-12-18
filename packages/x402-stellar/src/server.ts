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

import {
  X402_VERSION,
  type X402Challenge,
  type X402ServerConfig,
} from "./types";
import { verifyUsdcPayment } from "./verify";
import { defaultReplayCache, type ReplayCache } from "./replay-cache";
import { createSessionStore, type PaymentSession, type SessionStore } from "./sessions";
import { RECEIPT_WEBHOOK_EVENT, deliverReceiptWebhook } from "./webhooks";

const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public:  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

/**
 * Genera un memo único por challenge: corto (28 bytes Stellar) y aleatorio.
 * Formato: "fl-<20hex>" → 23 chars, dentro del límite Stellar.
 * Sessions reuse this memo as their server-issued id.
 */
function newMemo(): string {
  return "fl-" + randomUUID().replace(/-/g, "").slice(0, 20);
}

export interface X402StellarMiddlewareOpts extends X402ServerConfig {
  replayCache?: ReplayCache;
  sessionStore?: SessionStore;
  /** Test/runtime seam for Horizon verification; defaults to verifyUsdcPayment. */
  verifyPayment?: typeof verifyUsdcPayment;
}

export function x402Stellar(opts: X402StellarMiddlewareOpts): MiddlewareHandler {
  const cache = opts.replayCache ?? defaultReplayCache;
  const ttl = opts.challengeTtlSec ?? 300;
  const issuer = opts.usdcIssuer ?? USDC_ISSUERS[opts.network];
  const verifyPayment = opts.verifyPayment ?? verifyUsdcPayment;
  const sessionConfig = opts.session;
  const sessionStore = opts.sessionStore ?? createSessionStore();
  if (sessionConfig && sessionConfig.maxCalls === undefined && sessionConfig.windowSec === undefined) {
    throw new Error("x402Stellar: session requires maxCalls or windowSec");
  }
  if (sessionConfig?.maxCalls !== undefined && sessionConfig.maxCalls < 1) {
    throw new Error("x402Stellar: session.maxCalls must be >= 1");
  }
  if (sessionConfig?.windowSec !== undefined && sessionConfig.windowSec < 1) {
    throw new Error("x402Stellar: session.windowSec must be >= 1");
  }
  const sessionAmount = sessionConfig?.amountUsdc ?? opts.amountUsdc;
  const sessionWindowSec = sessionConfig?.windowSec ?? ttl;

  const issueChallenge = (c: Context): X402Challenge => {
    const memo = newMemo();
    const now = sessionStore.now();
    const challenge: X402Challenge = {
      version: X402_VERSION,
      network: opts.network,
      asset: { code: "USDC", issuer },
      amount: sessionConfig ? sessionAmount : opts.amountUsdc,
      destination: opts.destination,
      memo,
      expires_at: new Date(now + ttl * 1000).toISOString(),
      ...(sessionConfig
        ? {
            session: {
              amount: sessionAmount,
              ...(sessionConfig.maxCalls !== undefined ? { maxCalls: sessionConfig.maxCalls } : {}),
              ...(sessionConfig.windowSec !== undefined ? { windowSec: sessionConfig.windowSec } : {}),
            },
          }
        : {}),
    };
    if (sessionConfig) {
      sessionStore.issue({
        id: memo,
        scope: sessionConfig.scope ?? c.req.path,
        destination: opts.destination,
        amount: sessionAmount,
        maxCalls: sessionConfig.maxCalls ?? null,
        windowSec: sessionWindowSec,
        createdAtMs: now,
        expiresAtMs: now + ttl * 1000,
      });
    }
    c.header("X-PAYMENT-MEMO", memo);
    return challenge;
  };

  const sendReceiptWebhook = async (info: {
    txHash: string;
    amount: string;
    payer: string;
    memo: string;
    sessionId: string | null;
  }) => {
    const webhook = opts.receiptWebhook;
    if (!webhook) return;
    try {
      const result = await deliverReceiptWebhook(webhook, {
        event: RECEIPT_WEBHOOK_EVENT,
        providerId: webhook.providerId,
        txHash: info.txHash,
        amount: info.amount,
        payer: info.payer,
        memo: info.memo,
        sessionId: info.sessionId,
        createdAt: new Date(sessionStore.now()).toISOString(),
      });
      if (!result.delivered) {
        console.error(
          `[x402-stellar] receipt webhook failed: ${result.reason ?? "unknown"} (attempts=${result.attempts})`,
          result.errors?.join("; ") ?? "",
        );
      }
    } catch (err) {
      console.error("[x402-stellar] receipt webhook error:", err);
    }
  };

  const applySessionHeaders = (c: Context, session: PaymentSession) => {
    c.header("X-PAYMENT-SESSION", session.id);
    c.header("X-PAYMENT-SESSION-EXPIRES-AT", new Date(session.expiresAtMs).toISOString());
    if (session.maxCalls !== null) {
      c.header(
        "X-PAYMENT-SESSION-REMAINING",
        String(Math.max(0, session.maxCalls - session.callsUsed)),
      );
    }
  };

  return async (c: Context, next) => {
    // Si hay pathPattern y no matchea, dejar pasar libre
    if (opts.pathPattern && !opts.pathPattern.test(c.req.path)) {
      return next();
    }

    const sessionId = c.req.header("X-PAYMENT-SESSION")?.trim();
    if (sessionId) {
      const consumed = sessionStore.consume(sessionId, sessionConfig?.scope ?? c.req.path);
      if (!consumed.ok) {
        const challenge = issueChallenge(c);
        return c.json({ ...challenge, error: consumed.reason }, 402);
      }
      const session = consumed.session;
      applySessionHeaders(c, session);
      c.set("x402Payment" as any, {
        txHash: session.txHash,
        payer: session.payer,
        amount: session.amount,
        memo: session.id,
        sessionId: session.id,
      });
      await next();
      return;
    }

    const paymentHeader = c.req.header("X-PAYMENT");

    // ─── Sin pago: responder 402 con challenge ───────────────────────
    if (!paymentHeader) {
      return c.json(issueChallenge(c), 402);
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

    if (cache.has(txHash)) {
      return c.json(
        { error: "already_consumed", detail: "This payment was already used." },
        402
      );
    }

    // Si el cliente no envió memo, no podemos verificar sin él.
    // Lo recuperamos del request si fue enviado en query param "memo" como fallback,
    // o pedimos que se reenvíe el challenge (regenerar).
    if (!expectedMemo) {
      expectedMemo = c.req.query("memo");
    }
    if (!expectedMemo) {
      // No tenemos contra qué validar el memo → no podemos confirmar el pago
      const challenge = issueChallenge(c);
      return c.json({ ...challenge, error: "missing_memo" }, 402);
    }

    const result = await verifyPayment({
      txHash,
      expected: {
        destination: opts.destination,
        amountUsdc: sessionConfig ? sessionAmount : opts.amountUsdc,
        memo: expectedMemo,
        network: opts.network,
        usdcIssuer: issuer,
      },
      horizonUrl: opts.horizonUrl,
    });

    if (!result.ok) {
      return c.json({ error: result.reason, detail: result.detail }, 402);
    }

    // ─── Pago válido: marcar consumido + sesión / callback opcional ──
    cache.add(txHash);

    if (sessionConfig) {
      const activated = sessionStore.activate({
        id: expectedMemo,
        scope: sessionConfig.scope ?? c.req.path,
        payer: result.payer,
        txHash: result.txHash,
      });
      if (!activated.ok) {
        const challenge = issueChallenge(c);
        return c.json({ ...challenge, error: activated.reason }, 402);
      }
      const session = activated.session;
      applySessionHeaders(c, session);
      await sendReceiptWebhook({
        txHash: result.txHash,
        amount: result.amount,
        payer: result.payer,
        memo: result.memo,
        sessionId: session.id,
      });
      if (opts.onPaymentVerified) {
        try {
          await opts.onPaymentVerified({
            txHash: result.txHash,
            payer: result.payer,
            amount: result.amount,
            memo: result.memo,
            sessionId: session.id,
          });
        } catch (err) {
          // Loggear pero no fallar el request — el pago ya fue real
          console.error("[x402-stellar] onPaymentVerified callback error:", err);
        }
      }
      c.set("x402Payment" as any, {
        txHash: result.txHash,
        payer: result.payer,
        amount: result.amount,
        memo: result.memo,
        sessionId: session.id,
      });
      await next();
      return;
    }

    await sendReceiptWebhook({
      txHash: result.txHash,
      amount: result.amount,
      payer: result.payer,
      memo: result.memo,
      sessionId: null,
    });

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

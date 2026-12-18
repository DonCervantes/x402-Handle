// code/x402-stellar-middleware/src/types.ts
import { z } from "zod";
import type { ReceiptWebhookConfig } from "./webhooks";

export const X402_VERSION = "x402-stellar-1";

/**
 * Challenge enviado en el body de un 402 response.
 */
export const X402SessionOfferSchema = z.object({
  amount: z.string(),
  maxCalls: z.number().int().positive().optional(),
  windowSec: z.number().int().positive().optional(),
});
export type X402SessionOffer = z.infer<typeof X402SessionOfferSchema>;

export const X402ChallengeSchema = z.object({
  version: z.literal(X402_VERSION),
  network: z.enum(["testnet", "public"]),
  asset: z.object({
    code: z.literal("USDC"),
    issuer: z.string().regex(/^G[A-Z2-7]{55}$/),
  }),
  amount: z.string(),                          // "0.005" — formato Stellar
  destination: z.string().regex(/^G[A-Z2-7]{55}$/),
  memo: z.string().min(1).max(28),             // memo Stellar (28 bytes max)
  expires_at: z.string().datetime(),
  session: X402SessionOfferSchema.optional(),
});
export type X402Challenge = z.infer<typeof X402ChallengeSchema>;

/**
 * Paid session advertised by a provider: one settlement covers maxCalls
 * and/or windowSec seconds for one USDC amount.
 */
export interface X402SessionConfig {
  /** Maximum calls covered by one settlement (including the paying call). */
  maxCalls?: number;
  /** Session lifetime in seconds after activation. Defaults to challengeTtlSec. */
  windowSec?: number;
  /** One-time USDC price of the session. Defaults to amountUsdc. */
  amountUsdc?: string;
  /** Scope key binding the session. Defaults to the request path. */
  scope?: string;
}

/**
 * Configuración del middleware en el servidor.
 */
export interface X402ServerConfig {
  destination: string;                          // G... cuenta del proveedor
  amountUsdc: string;                           // "0.005"
  network: "testnet" | "public";
  horizonUrl?: string;                          // default per network
  usdcIssuer?: string;                          // default per network
  challengeTtlSec?: number;                     // default 300 (5 min)
  /**
   * Llamado después de verificar exitosamente. Útil para registrar
   * el pago en el contrato Soroban o en una DB local.
   */
  onPaymentVerified?: (info: {
    txHash: string;
    payer: string;
    amount: string;
    memo: string;
    sessionId?: string;
  }) => Promise<void> | void;
  /**
   * Si está presente, el middleware sólo acepta requests cuyo path
   * matchee este pattern (regex). Útil para mezclar endpoints pagos y libres.
   */
  pathPattern?: RegExp;
  /**
   * Optional paid session offer: one settlement covers N calls and/or a time
   * window. Session ids are server-issued challenge memos (never client ids).
   */
  session?: X402SessionConfig;
  /**
   * Optional signed receipt webhook after a verified payment. URLs are
   * restricted by config.allowlist or X402_WEBHOOK_ALLOWLIST.
   */
  receiptWebhook?: ReceiptWebhookConfig;
}

/**
 * Razones por las que un X-PAYMENT no se acepta.
 */
export type VerifyFailureReason =
  | "missing_header"
  | "tx_not_found"
  | "tx_failed"
  | "memo_mismatch"
  | "destination_mismatch"
  | "asset_mismatch"
  | "underpayment"
  | "already_consumed"
  | "challenge_expired"
  | "session_not_found"
  | "session_expired"
  | "session_scope_mismatch"
  | "session_exhausted"
  | "horizon_error";

export type VerifyResult =
  | { ok: true; payer: string; amount: string; txHash: string; memo: string }
  | { ok: false; reason: VerifyFailureReason; detail?: string };

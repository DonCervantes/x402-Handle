// code/x402-stellar-middleware/src/types.ts
import { z } from "zod";

export const X402_VERSION = "x402-stellar-1";

/**
 * A payment method the server is willing to accept.
 *
 * - `{ asset: "USDC" }` — direct USDC payment (default, always present).
 * - `{ asset: "XLM",  via: "path_payment_strict_receive" }` — agent sends XLM,
 *   DEX routes to USDC; provider always receives the exact USDC amount.
 * - `{ asset: "EURC", via: "path_payment_strict_receive" }` — same, but source is EURC.
 */
export const PaymentMethodSchema = z.discriminatedUnion("asset", [
  z.object({
    asset: z.literal("USDC"),
  }),
  z.object({
    asset: z.literal("XLM"),
    via: z.literal("path_payment_strict_receive"),
  }),
  z.object({
    asset: z.literal("EURC"),
    via: z.literal("path_payment_strict_receive"),
    /** Circle EURC issuer on this network. */
    issuer: z.string().regex(/^G[A-Z2-7]{55}$/),
  }),
]);
export type PaymentMethod = z.infer<typeof PaymentMethodSchema>;

/**
 * The subset of PaymentMethod that uses a DEX path payment (i.e. not direct USDC).
 * Used by X402ServerConfig.acceptsPathPayment.
 */
export type PathPaymentMethod =
  | { asset: "XLM"; via: "path_payment_strict_receive" }
  | { asset: "EURC"; via: "path_payment_strict_receive"; issuer: string };

/**
 * Challenge enviado en el body de un 402 response.
 */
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
  /**
   * Alternative payment methods the server accepts in addition to direct USDC.
   * When present, the client may choose any entry and build the corresponding
   * Stellar operation. Absent means direct USDC only.
   */
  accepts: z.array(PaymentMethodSchema).optional(),
});
export type X402Challenge = z.infer<typeof X402ChallengeSchema>;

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
   * Additional payment methods advertised in the 402 challenge `accepts` array.
   * Include `{ asset: "XLM", via: "path_payment_strict_receive" }` to allow
   * agents that only hold XLM (or EURC) to pay via a DEX path payment.
   * The provider always receives the exact USDC amount regardless of which
   * method the agent chooses.
   */
  acceptsPathPayment?: PathPaymentMethod[];
  /**
   * Llamado después de verificar exitosamente. Útil para registrar
   * el pago en el contrato Soroban o en una DB local.
   */
  onPaymentVerified?: (info: {
    txHash: string;
    payer: string;
    amount: string;
    memo: string;
  }) => Promise<void> | void;
  /**
   * Si está presente, el middleware sólo acepta requests cuyo path
   * matchee este pattern (regex). Útil para mezclar endpoints pagos y libres.
   */
  pathPattern?: RegExp;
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
  | "horizon_error";

export type VerifyResult =
  | { ok: true; payer: string; amount: string; txHash: string; memo: string }
  | { ok: false; reason: VerifyFailureReason; detail?: string };

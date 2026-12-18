// Signed receipt webhooks (#168): after Horizon verification succeeds the
// middleware can POST a signed receipt to provider-registered URLs that are
// restricted by an allowlist. Failures retry with exponential backoff without
// re-running the request handler or unlocking the resource twice.

import { createHmac, timingSafeEqual } from "node:crypto";

export const RECEIPT_WEBHOOK_EVENT = "x402.payment.verified";

export interface ReceiptWebhookPayload {
  event: typeof RECEIPT_WEBHOOK_EVENT;
  providerId: string;
  txHash: string;
  amount: string;
  payer: string;
  memo: string;
  sessionId: string | null;
  createdAt: string;
}

export interface ReceiptWebhookConfig {
  providerId: string;
  /** Shared HMAC-SHA256 secret used to sign every receipt. */
  secret: string;
  /** Provider-registered receiver URLs. */
  urls: string[];
  /**
   * Allowed origins or origin+path prefixes. Defaults to the comma-separated
   * X402_WEBHOOK_ALLOWLIST env var; when empty, nothing is delivered.
   */
  allowlist?: string[];
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ReceiptWebhookResult {
  delivered: boolean;
  attempts: number;
  reason?: "not_allowlisted" | "no_urls" | "delivery_failed";
  errors?: string[];
}

export function parseWebhookAllowlist(raw: string | undefined | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function isWebhookUrlAllowed(url: string, allowlist: string[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") return false;

  for (const entry of allowlist) {
    let allowed: URL;
    try {
      allowed = new URL(entry);
    } catch {
      continue;
    }
    if (allowed.origin !== target.origin) continue;
    if (target.href === allowed.href) return true;
    const allowedPath = allowed.pathname.replace(/\/+$/, "");
    if (allowedPath === "") return true;
    if (target.pathname === allowedPath || target.pathname.startsWith(`${allowedPath}/`)) {
      return true;
    }
  }
  return false;
}

export function receiptSignaturePayload(payload: string, timestampSec: number): string {
  return `${timestampSec}.${payload}`;
}

export function signReceipt(payload: string, secret: string, timestampSec: number): string {
  const digest = createHmac("sha256", secret)
    .update(receiptSignaturePayload(payload, timestampSec))
    .digest("hex");
  return `sha256=${digest}`;
}

export function verifyReceiptSignature(opts: {
  payload: string;
  signature: string;
  secret: string;
  timestampSec: number;
  nowSec?: number;
  maxAgeSec?: number;
}): boolean {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = opts.maxAgeSec ?? 300;
  if (!Number.isFinite(opts.timestampSec)) return false;
  if (Math.abs(nowSec - opts.timestampSec) > maxAgeSec) return false;
  if (!opts.signature.startsWith("sha256=")) return false;
  const provided = Buffer.from(opts.signature, "utf8");
  const expected = Buffer.from(signReceipt(opts.payload, opts.secret, opts.timestampSec), "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function deliverReceiptWebhook(
  config: ReceiptWebhookConfig,
  payload: ReceiptWebhookPayload,
): Promise<ReceiptWebhookResult> {
  if (config.urls.length === 0) {
    return { delivered: false, attempts: 0, reason: "no_urls" };
  }
  const allowlist = config.allowlist ?? parseWebhookAllowlist(process.env.X402_WEBHOOK_ALLOWLIST);
  const urls = config.urls.filter((url) => isWebhookUrlAllowed(url, allowlist));
  if (urls.length === 0) {
    return { delivered: false, attempts: 0, reason: "not_allowlisted" };
  }

  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const maxAttempts = Math.max(1, config.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, config.baseDelayMs ?? 250);
  const timeoutMs = config.timeoutMs ?? 2000;
  const body = JSON.stringify(payload);
  const idempotencyKey = payload.txHash || payload.memo;

  let maxAttemptsUsed = 0;
  const errors: string[] = [];
  let allDelivered = true;

  await Promise.all(
    urls.map(async (url) => {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        maxAttemptsUsed = Math.max(maxAttemptsUsed, attempt);
        const timestampSec = Math.floor(Date.now() / 1000);
        try {
          const response = await fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-x402-receipt-event": payload.event,
              "x-x402-receipt-timestamp": String(timestampSec),
              "x-x402-receipt-signature": signReceipt(body, config.secret, timestampSec),
              "idempotency-key": idempotencyKey,
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.ok) return;
          errors.push(`${url}: HTTP ${response.status}`);
        } catch (error) {
          errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (attempt < maxAttempts) {
          await sleep(baseDelayMs * 2 ** (attempt - 1));
        }
      }
      allDelivered = false;
    }),
  );

  return {
    delivered: allDelivered,
    attempts: maxAttemptsUsed,
    ...(allDelivered ? {} : { reason: "delivery_failed" as const, errors }),
  };
}

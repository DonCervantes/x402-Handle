// Verificación en Horizon de los pagos indexados desde `pay_log`.
//
// `log_payment` del registry no requiere auth: cualquiera puede escribir un
// tx_hash inventado. Para el Trust Score (volumen 30d, recencia y conteo de
// pagos) solo cuentan pagos que existen en Horizon, son exitosos y contienen un
// pago USDC al owner del provider por el monto registrado.
import { stellar } from "sources";

export const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
} as const;

export const MAX_PAYMENTS_VERIFIED = 200;

export type PaymentRow = {
  txHash: string;
  payerAccount: string;
  amountUsdc: number;
  paidAt: string;
};

export type PaymentExpected = {
  destination: string;
  amountUsdc: number;
};

export type PaymentVerifier = (txHash: string, expected: PaymentExpected) => Promise<boolean>;

export type HorizonPaymentOp = {
  type: string;
  to?: string;
  amount?: string;
  assetCode?: string;
  assetIssuer?: string;
};

export type HorizonTransaction = {
  successful: boolean;
  operations: HorizonPaymentOp[];
};

export type VerifiedFinancialStats = {
  volume30dUsdc: number;
  paymentCount30d: number;
  uniquePayers30d: number;
  lastPaymentAt: string | null;
  paymentCountLifetime: number;
};

export function currentUsdcIssuer(): string {
  return process.env.STELLAR_NETWORK === "public" ? USDC_ISSUERS.public : USDC_ISSUERS.testnet;
}

function isPaymentOp(type: string): boolean {
  return type === "payment" || type.startsWith("path_payment");
}

function amountsMatch(actual: number, expected: number): boolean {
  return Number.isFinite(actual) && actual > 0 && Math.abs(actual - expected) < 1e-7;
}

/**
 * True si la transacción es exitosa y contiene un pago USDC al owner por el
 * monto exacto registrado.
 */
export function isMatchingUsdcPayment(
  tx: HorizonTransaction,
  expected: PaymentExpected,
  issuer: string = currentUsdcIssuer(),
): boolean {
  if (!tx.successful) return false;
  return tx.operations.some(
    (op) =>
      isPaymentOp(op.type) &&
      op.to === expected.destination &&
      op.assetCode === "USDC" &&
      op.assetIssuer === issuer &&
      amountsMatch(Number(op.amount), expected.amountUsdc),
  );
}

export async function verifyPaymentOnHorizon(
  txHash: string,
  expected: PaymentExpected,
): Promise<boolean> {
  try {
    const tx = await stellar.getTransaction(txHash);
    return isMatchingUsdcPayment(tx, expected);
  } catch {
    // 404 / red caída: no verificable, no cuenta (fail closed).
    return false;
  }
}

const DEFAULT_CACHE_TTL_MS = 60_000;

/**
 * Envuelve un verificador con cache en memoria (por tx_hash + owner + monto)
 * para no golpear Horizon en cada request de inteligencia/recomendación.
 */
export function createCachedVerifier(
  verifier: PaymentVerifier = verifyPaymentOnHorizon,
  ttlMs: number = DEFAULT_CACHE_TTL_MS,
  now: () => number = Date.now,
): PaymentVerifier {
  const cache = new Map<string, { verified: boolean; expiresAt: number }>();
  return async (txHash, expected) => {
    const key = `${txHash}:${expected.destination}:${expected.amountUsdc}`;
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.verified;
    const verified = await verifier(txHash, expected);
    if (cache.size >= 5_000) cache.clear();
    cache.set(key, { verified, expiresAt: now() + ttlMs });
    return verified;
  };
}

/**
 * Calcula las estadísticas financieras usando SOLO los pagos verificados en
 * Horizon. Los pagos falsos (log_payment sin tx real) no suman volumen ni
 * cuentan para recencia.
 */
export async function summarizeVerifiedPayments(
  rows: PaymentRow[],
  ownerAccount: string,
  verifier: PaymentVerifier = createCachedVerifier(),
  now: Date = new Date(),
): Promise<VerifiedFinancialStats> {
  const cutoff = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  const verifiedFlags: boolean[] = new Array(rows.length).fill(false);
  const BATCH_SIZE = 8;

  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((row) =>
        verifier(row.txHash, { destination: ownerAccount, amountUsdc: row.amountUsdc }),
      ),
    );
    results.forEach((verified, index) => {
      verifiedFlags[start + index] = verified;
    });
  }

  let volume30dUsdc = 0;
  let paymentCount30d = 0;
  let paymentCountLifetime = 0;
  let lastPaymentAtMs: number | null = null;
  const payers30d = new Set<string>();

  rows.forEach((row, index) => {
    if (!verifiedFlags[index]) return;
    paymentCountLifetime += 1;
    const paidAtMs = new Date(row.paidAt).getTime();
    if (lastPaymentAtMs === null || paidAtMs > lastPaymentAtMs) lastPaymentAtMs = paidAtMs;
    if (paidAtMs >= cutoff) {
      volume30dUsdc += row.amountUsdc;
      paymentCount30d += 1;
      payers30d.add(row.payerAccount);
    }
  });

  return {
    volume30dUsdc: Number(volume30dUsdc.toFixed(7)),
    paymentCount30d,
    uniquePayers30d: payers30d.size,
    lastPaymentAt: lastPaymentAtMs === null ? null : new Date(lastPaymentAtMs).toISOString(),
    paymentCountLifetime,
  };
}

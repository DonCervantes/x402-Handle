// Ticket 4.4 — datos de providers Stellar (registry on-chain espejado en
// Postgres por apps/cli/indexer.ts) + KYB mock + Trust Score.
// Deliberadamente separado del data layer legacy (EVM/Solana) en ./postgres-live
// y ./analytics-source — son dominios distintos, no se mezclan.
import type { ProviderIntelligence, StatsOverview, StellarProvider } from "contracts";
import { computeTrustScore, rankProviders, type RankedProvider, type RankOptions } from "intelligence";
import { kyb } from "sources";
import {
  MAX_PAYMENTS_VERIFIED,
  createCachedVerifier,
  summarizeVerifiedPayments,
  type PaymentRow,
  type PaymentVerifier,
  type VerifiedFinancialStats,
} from "./payment-verification";
const { getKybStatus } = kyb;

const defaultPaymentVerifier = createCachedVerifier();

type PaymentDbRow = {
  tx_hash: string;
  payer_account: string;
  amount_usdc: string | number;
  paid_at: Date | string;
};

type ProviderRow = {
  id: string;
  contract_id: string;
  provider_id: number | string;
  name: string;
  endpoint: string;
  price_usdc: string;
  owner_account: string;
  payment_asset: string;
  category: string | null;
  active: boolean;
  created_at: Date | string;
  last_seen_at: Date | string | null;
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapProviderRow(row: ProviderRow): StellarProvider {
  return {
    id: row.id,
    contractId: row.contract_id,
    providerId: Number(row.provider_id),
    name: row.name,
    endpoint: row.endpoint,
    priceUsdc: Number(row.price_usdc),
    ownerAccount: row.owner_account,
    paymentAsset: row.payment_asset,
    category: row.category,
    active: row.active,
    createdAt: toIso(row.created_at),
    lastSeenAt: row.last_seen_at ? toIso(row.last_seen_at) : null,
  };
}

export async function listStellarProviders(): Promise<StellarProvider[]> {
  const rows = await Bun.sql<ProviderRow[]>`
    SELECT id, contract_id, provider_id, name, endpoint, price_usdc,
           owner_account, payment_asset, category, active, created_at, last_seen_at
    FROM providers
    ORDER BY provider_id ASC
  `;
  return rows.map(mapProviderRow);
}

export async function getStellarProviderById(id: string): Promise<StellarProvider | null> {
  const rows = await Bun.sql<ProviderRow[]>`
    SELECT id, contract_id, provider_id, name, endpoint, price_usdc,
           owner_account, payment_asset, category, active, created_at, last_seen_at
    FROM providers
    WHERE id = ${id}
  `;
  return rows[0] ? mapProviderRow(rows[0]) : null;
}

/**
 * Estadísticas financieras para el Trust Score. Solo cuentan pagos cuya
 * transacción existe en Horizon (éxito + pago USDC al owner por el monto
 * registrado): las entradas de log_payment sin transacción real se ignoran.
 * Se limita a los MAX_PAYMENTS_VERIFIED pagos más recientes para acotar las
 * llamadas a Horizon por request.
 */
async function getFinancialStats(
  providerId: string,
  ownerAccount: string,
  verifier: PaymentVerifier = defaultPaymentVerifier,
): Promise<VerifiedFinancialStats> {
  const dbRows = await Bun.sql<PaymentDbRow[]>`
    SELECT tx_hash, payer_account, amount_usdc, paid_at
    FROM payments
    WHERE provider_id = ${providerId}
    ORDER BY paid_at DESC
    LIMIT ${MAX_PAYMENTS_VERIFIED}
  `;
  const rows: PaymentRow[] = dbRows.map((row) => ({
    txHash: row.tx_hash,
    payerAccount: row.payer_account,
    amountUsdc: Number(row.amount_usdc),
    paidAt: toIso(row.paid_at),
  }));
  return summarizeVerifiedPayments(rows, ownerAccount, verifier);
}

/**
 * Disputas/incidentes reportados. No hay tabla de disputas en el POC (no hay
 * mecanismo de reporte todavía — roadmap v2), así que siempre es 0. Se deja
 * explícito en vez de inventar un valor para no falsear el Trust Score.
 */
function getDisputeCount(_providerId: string): number {
  return 0;
}

export async function getProviderIntelligence(
  id: string,
  verifier: PaymentVerifier = defaultPaymentVerifier,
): Promise<ProviderIntelligence | null> {
  const provider = await getStellarProviderById(id);
  if (!provider) return null;

  const [kyb, financial] = await Promise.all([
    getKybStatus(id),
    getFinancialStats(id, provider.ownerAccount, verifier),
  ]);
  const disputeCount = getDisputeCount(id);

  const trustScore = computeTrustScore({
    registeredAt: new Date(provider.createdAt),
    volume30dUsdc: financial.volume30dUsdc,
    kybStatus: kyb.status,
    disputeCount,
    paymentCount: financial.paymentCountLifetime,
    lastPaymentAt: financial.lastPaymentAt ? new Date(financial.lastPaymentAt) : null,
  });

  return {
    provider,
    kyb: {
      status: kyb.status,
      kybProvider: kyb.kybProvider,
      kybTier: kyb.kybTier,
      verifiedAt: kyb.verifiedAt,
      // El único KYB disponible es el mock de `sources/kyb/mock.ts`.
      demo: true,
    },
    financial: {
      volume30dUsdc: financial.volume30dUsdc,
      paymentCount30d: financial.paymentCount30d,
      uniquePayers30d: financial.uniquePayers30d,
      lastPaymentAt: financial.lastPaymentAt,
    },
    trustScore,
  };
}

/**
 * Ticket 5.6 (playground, paso "recommend") — ranking determinístico
 * (packages/intelligence/src/ranker.ts), sin IA. El insight con LLM (4.5/4.6)
 * queda diferido; esto es lo que el doc llama "el ranker sí queda".
 */
export async function recommendStellarProviders(opts: RankOptions): Promise<RankedProvider[]> {
  const providers = await listStellarProviders();
  const candidates = await Promise.all(
    providers.map(async (provider) => {
      const intelligence = await getProviderIntelligence(provider.id);
      return intelligence ? { provider, trustScore: intelligence.trustScore } : null;
    }),
  );
  return rankProviders(candidates.filter((c): c is NonNullable<typeof c> => c !== null), opts);
}

/**
 * Ticket 5.7 — GET /stats/overview. Agregado en vivo (no hay cron
 * `apps/cli/stats.ts` en este POC): a la escala del hackathon, una query
 * directa sobre `providers`/`payments` es suficientemente rápida.
 */
export async function getStatsOverview(): Promise<StatsOverview> {
  const providers = await listStellarProviders();

  // Solo existe KYB demo (mock): no se cuenta ningún provider como verificado
  // real. Cuando haya SEP-12 real, contar aquí los no-demo en estado verified.
  const verifiedProviderCount = 0;

  const [lifetime] = await Bun.sql<
    Array<{ volume: string | null; count: string | number }>
  >`SELECT COALESCE(SUM(amount_usdc), 0) AS volume, COUNT(*) AS count FROM payments`;
  const [last30d] = await Bun.sql<
    Array<{ volume: string | null; count: string | number; unique_payers: string | number }>
  >`
    SELECT COALESCE(SUM(amount_usdc), 0) AS volume, COUNT(*) AS count,
           COUNT(DISTINCT payer_account) AS unique_payers
    FROM payments
    WHERE paid_at >= now() - interval '30 days'
  `;

  const categoryBreakdown = Object.entries(
    providers.reduce<Record<string, number>>((acc, p) => {
      const key = p.category ?? "sin categoría";
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
  )
    .map(([category, providerCount]) => ({ category, providerCount }))
    .sort((a, b) => b.providerCount - a.providerCount);

  return {
    providerCount: providers.length,
    activeProviderCount: providers.filter((p) => p.active).length,
    verifiedProviderCount,
    paymentCountLifetime: Number(lifetime?.count ?? 0),
    volumeLifetimeUsdc: Number(lifetime?.volume ?? 0),
    volume30dUsdc: Number(last30d?.volume ?? 0),
    paymentCount30d: Number(last30d?.count ?? 0),
    uniqueAgentCount30d: Number(last30d?.unique_payers ?? 0),
    categoryBreakdown,
    generatedAt: new Date().toISOString(),
  };
}

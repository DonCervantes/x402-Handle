// Ticket 4.4 — datos de providers Stellar (registry on-chain espejado en
// Postgres por apps/cli/indexer.ts) + KYB mock + Trust Score.
// Deliberadamente separado del data layer legacy (EVM/Solana) en ./postgres-live
// y ./analytics-source — son dominios distintos, no se mezclan.
import type {
  ProbeStatus,
  ProviderAvailability,
  ProviderIntelligence,
  StatsOverview,
  StellarProvider,
} from "contracts";
import {
  computeTrustScore,
  rankProviders,
  type RankedProvider,
  type RankOptions,
} from "intelligence";
import { kyb, probes } from "sources";
const { getKybStatus } = kyb;
const { DEFAULT_PROBE_WINDOW_HOURS, emptyProviderAvailability, summarizeProbes } = probes;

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

type FinancialStats = {
  volume30dUsdc: number;
  paymentCount30d: number;
  uniquePayers30d: number;
  lastPaymentAt: string | null;
  paymentCountLifetime: number;
};

async function getFinancialStats(providerId: string): Promise<FinancialStats> {
  const [agg30d] = await Bun.sql<
    Array<{
      volume: string | null;
      count: string | number;
      unique_payers: string | number;
    }>
  >`
    SELECT
      COALESCE(SUM(amount_usdc), 0) AS volume,
      COUNT(*) AS count,
      COUNT(DISTINCT payer_account) AS unique_payers
    FROM payments
    WHERE provider_id = ${providerId} AND paid_at >= now() - interval '30 days'
  `;
  const [lifetime] = await Bun.sql<Array<{ count: string | number }>>`
    SELECT COUNT(*) AS count FROM payments WHERE provider_id = ${providerId}
  `;
  const [latest] = await Bun.sql<Array<{ paid_at: Date | string }>>`
    SELECT paid_at FROM payments WHERE provider_id = ${providerId} ORDER BY paid_at DESC LIMIT 1
  `;

  return {
    volume30dUsdc: Number(agg30d?.volume ?? 0),
    paymentCount30d: Number(agg30d?.count ?? 0),
    uniquePayers30d: Number(agg30d?.unique_payers ?? 0),
    lastPaymentAt: latest ? toIso(latest.paid_at) : null,
    paymentCountLifetime: Number(lifetime?.count ?? 0),
  };
}

/**
 * Disputas/incidentes reportados. No hay tabla de disputas en el POC (no hay
 * mecanismo de reporte todavía — roadmap v2), así que siempre es 0. Se deja
 * explícito en vez de inventar un valor para no falsear el Trust Score.
 */
function getDisputeCount(_providerId: string): number {
  return 0;
}

type ProbeRow = {
  probed_at: Date | string;
  status: ProbeStatus;
  ok: boolean;
  mismatch: boolean;
  latency_ms: number | null;
  http_status: number | null;
};

function probeWindowHours(): number {
  const parsed = Number(process.env.PROBE_WINDOW_HOURS ?? DEFAULT_PROBE_WINDOW_HOURS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PROBE_WINDOW_HOURS;
}

export async function getProviderAvailability(
  providerId: string,
  windowHours: number = probeWindowHours(),
): Promise<ProviderAvailability> {
  const rows = await Bun.sql<ProbeRow[]>`
    SELECT probed_at, status, ok, mismatch, latency_ms, http_status
    FROM provider_probes
    WHERE provider_id = ${providerId}
      AND probed_at >= now() - make_interval(hours => ${Math.ceil(windowHours)}::int)
    ORDER BY probed_at ASC
  `;
  if (rows.length === 0) return emptyProviderAvailability(windowHours);
  return summarizeProbes(
    rows.map((row) => ({
      probedAt: toIso(row.probed_at),
      status: row.status,
      ok: Boolean(row.ok),
      mismatch: Boolean(row.mismatch),
      latencyMs: row.latency_ms === null ? null : Number(row.latency_ms),
      httpStatus: row.http_status === null ? null : Number(row.http_status),
    })),
    { windowHours },
  );
}

export async function getProviderIntelligence(id: string): Promise<ProviderIntelligence | null> {
  const provider = await getStellarProviderById(id);
  if (!provider) return null;

  const [kyb, financial, availability] = await Promise.all([
    getKybStatus(id),
    getFinancialStats(id),
    getProviderAvailability(id),
  ]);
  const disputeCount = getDisputeCount(id);

  const trustScore = computeTrustScore({
    registeredAt: new Date(provider.createdAt),
    volume30dUsdc: financial.volume30dUsdc,
    kybStatus: kyb.status,
    disputeCount,
    paymentCount: financial.paymentCountLifetime,
    lastPaymentAt: financial.lastPaymentAt ? new Date(financial.lastPaymentAt) : null,
    availability: {
      uptimeRatio: availability.uptimeRatio,
      challengeMismatchCount: availability.challengeMismatchCount,
      probeCount: availability.probeCount,
    },
  });

  return {
    provider,
    kyb: {
      status: kyb.status,
      kybProvider: kyb.kybProvider,
      kybTier: kyb.kybTier,
      verifiedAt: kyb.verifiedAt,
    },
    financial: {
      volume30dUsdc: financial.volume30dUsdc,
      paymentCount30d: financial.paymentCount30d,
      uniquePayers30d: financial.uniquePayers30d,
      lastPaymentAt: financial.lastPaymentAt,
    },
    availability,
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
  return rankProviders(
    candidates.filter((c): c is NonNullable<typeof c> => c !== null),
    opts,
  );
}

/**
 * Ticket 5.7 — GET /stats/overview. Agregado en vivo (no hay cron
 * `apps/cli/stats.ts` en este POC): a la escala del hackathon, una query
 * directa sobre `providers`/`payments` es suficientemente rápida.
 */
export async function getStatsOverview(): Promise<StatsOverview> {
  const providers = await listStellarProviders();

  const verifiedFlags = await Promise.all(
    providers.map(async (p) => (await getKybStatus(p.id)).status === "verified"),
  );
  const verifiedProviderCount = verifiedFlags.filter(Boolean).length;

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

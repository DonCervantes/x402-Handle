/**
 * Issue #205 — Availability probe worker.
 *
 * Calls every registered Stellar provider endpoint without `X-PAYMENT` on an
 * interval, expects a valid 402 x402-stellar challenge matching the registry
 * (price, destination, asset), and appends the result to `provider_probes`.
 *
 * Uso:
 *   bun --env-file=.env apps/cli/scripts/probe-worker.ts           # loop cada N min
 *   bun --env-file=.env apps/cli/scripts/probe-worker.ts --once    # una pasada
 *
 * Requiere en .env: DATABASE_URL, KYB_ALLOWED_HOSTS (o PROBE_ALLOWED_HOSTS).
 * Opcional: PROBE_INTERVAL_MINUTES (default 5).
 */
import { probeUrlSafetyPolicy, probes } from "sources";
import { type ProbeWorkerProvider, type ProbeWorkerRecord, runProbePass } from "./probes/runner";

type ProviderRow = {
  id: string;
  endpoint: string;
  price_usdc: string | number;
  owner_account: string;
  payment_asset: string;
};

function parseIntervalMinutes(raw: string | undefined): number {
  const value = Number(raw ?? "5");
  if (!Number.isFinite(value) || value <= 0) return 5;
  return value;
}

async function listProviders(): Promise<ProbeWorkerProvider[]> {
  const rows = await Bun.sql<ProviderRow[]>`
    SELECT id, endpoint, price_usdc, owner_account, payment_asset
    FROM providers
    ORDER BY provider_id ASC
  `;
  return rows.map((row) => ({
    id: row.id,
    endpoint: row.endpoint,
    priceUsdc: Number(row.price_usdc),
    ownerAccount: row.owner_account,
    paymentAsset: row.payment_asset,
  }));
}

async function saveProbe(record: ProbeWorkerRecord): Promise<void> {
  await Bun.sql`
    INSERT INTO provider_probes (
      provider_id, probed_at, status, ok, mismatch, latency_ms, http_status, detail
    ) VALUES (
      ${record.providerId}, ${record.probedAt.toISOString()}, ${record.status},
      ${record.ok}, ${record.mismatch}, ${record.latencyMs}, ${record.httpStatus},
      ${record.detail}
    )
  `;
}

async function main(): Promise<void> {
  const policy = probeUrlSafetyPolicy();
  if ((policy.allowlist ?? []).length === 0) {
    console.error(
      "Missing KYB_ALLOWED_HOSTS (or PROBE_ALLOWED_HOSTS) in .env; refusing to probe without an allowlist.",
    );
    process.exit(1);
  }

  const once = process.argv.includes("--once");
  const intervalMinutes = parseIntervalMinutes(process.env.PROBE_INTERVAL_MINUTES);

  do {
    const startedAt = Date.now();
    const summary = await runProbePass({
      listProviders,
      probe: (provider) => probes.probeProviderEndpoint(provider),
      saveProbe,
      onError: (provider, error) => {
        console.error(`[probe-worker] failed to save probe for ${provider.id}:`, error);
      },
    });
    console.log(
      `[probe-worker] providers=${summary.providers} probed=${summary.probed} ok=${summary.ok} mismatches=${summary.mismatches} errors=${summary.errors} elapsed_ms=${Date.now() - startedAt}`,
    );
    if (!once) {
      await new Promise((resolve) => setTimeout(resolve, intervalMinutes * 60_000));
    }
  } while (!once);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[probe-worker] fatal:", error);
    process.exit(1);
  });
}

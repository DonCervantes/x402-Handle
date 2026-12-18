/**
 * Ticket 3.4 — Indexer: lee eventos del registry on-chain (Soroban) y los
 * espeja en Postgres (tablas providers/payments/indexer_state).
 *
 * Uso:
 *   bun --env-file=.env apps/cli/indexer.ts            # corre una pasada y termina
 *   bun --env-file=.env apps/cli/indexer.ts --watch    # corre en loop cada 5s
 *
 * Requiere en .env: REGISTRY_CONTRACT_ID, SOROBAN_RPC_URL, DATABASE_URL.
 */
import { stellar } from "sources";
import {
  syncEvents,
  type IndexerEventPage,
  type IndexerHandlers,
  type IndexerStore,
  type RawPaymentLog,
  type RawProvider,
} from "./indexer-core";

const CONTRACT_ID = process.env.REGISTRY_CONTRACT_ID ?? "";

const POLL_LIMIT = 1000;

function providerRowId(providerId: bigint): string {
  return `${CONTRACT_ID}/${providerId}`;
}

function stroopsToUsdc(stroops: bigint): string {
  return (Number(stroops) / 10_000_000).toFixed(7);
}

function tsToIso(unixSeconds: bigint): string {
  return new Date(Number(unixSeconds) * 1000).toISOString();
}

async function getLastLedger(): Promise<number | null> {
  const rows = await Bun.sql`SELECT value FROM indexer_state WHERE key = 'last_ledger'`;
  if (rows.length > 0) return Number(rows[0].value);
  return null;
}

async function setLastLedger(ledger: number): Promise<void> {
  await Bun.sql`
    INSERT INTO indexer_state (key, value, updated_at)
    VALUES ('last_ledger', ${String(ledger)}, now())
    ON CONFLICT (key) DO UPDATE SET value = ${String(ledger)}, updated_at = now()
  `;
}

async function upsertProvider(p: RawProvider, ledgerClosedAt: string): Promise<void> {
  await Bun.sql`
    INSERT INTO providers (
      id, contract_id, provider_id, name, endpoint, price_usdc,
      owner_account, payment_asset, category, active, created_at, last_seen_at, metadata
    ) VALUES (
      ${providerRowId(p.id)}, ${CONTRACT_ID}, ${Number(p.id)}, ${p.name}, ${p.endpoint},
      ${stroopsToUsdc(p.price_stroops)}, ${p.owner}, 'USDC', ${p.category},
      ${p.active}, ${tsToIso(p.created_at)}, ${ledgerClosedAt}, '{}'::jsonb
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      endpoint = EXCLUDED.endpoint,
      price_usdc = EXCLUDED.price_usdc,
      category = EXCLUDED.category,
      active = EXCLUDED.active,
      last_seen_at = EXCLUDED.last_seen_at
  `;
}

async function setProviderActive(
  providerId: bigint,
  active: boolean,
  ledgerClosedAt: string,
): Promise<void> {
  await Bun.sql`
    UPDATE providers
    SET active = ${active}, last_seen_at = ${ledgerClosedAt}
    WHERE id = ${providerRowId(providerId)}
  `;
}

async function upsertPayment(log: RawPaymentLog, ledger: number): Promise<void> {
  const txHashHex = Buffer.from(log.tx_hash).toString("hex");
  await Bun.sql`
    INSERT INTO payments (
      tx_hash, provider_id, payer_account, amount_usdc, ledger, paid_at
    ) VALUES (
      ${txHashHex}, ${providerRowId(log.provider_id)}, ${log.payer},
      ${stroopsToUsdc(log.amount)}, ${ledger}, ${tsToIso(log.timestamp)}
    )
    ON CONFLICT (tx_hash) DO NOTHING
  `;
}

const store: IndexerStore = {
  getLastLedger,
  setLastLedger,
  getLatestLedger: () => stellar.getLatestLedger(),
  getEvents: (opts): Promise<IndexerEventPage> => stellar.getContractEventsPage(opts),
};

const handlers: IndexerHandlers = {
  onProvider: upsertProvider,
  onProviderActive: setProviderActive,
  onPayment: upsertPayment,
};

async function runOnce(): Promise<{ ledger: number; providers: number; payments: number }> {
  return await syncEvents(store, handlers, {
    contractId: CONTRACT_ID,
    limit: POLL_LIMIT,
  });
}

async function main(): Promise<void> {
  if (!CONTRACT_ID) {
    console.error("Missing REGISTRY_CONTRACT_ID in .env");
    process.exit(1);
  }
  const watch = process.argv.includes("--watch");
  do {
    const result = await runOnce();
    console.log(
      `[indexer] ledger=${result.ledger} providers_seen=${result.providers} payments_seen=${result.payments}`,
    );
    if (watch) await new Promise((r) => setTimeout(r, 5000));
  } while (watch);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[indexer] fatal:", err);
    process.exit(1);
  });
}

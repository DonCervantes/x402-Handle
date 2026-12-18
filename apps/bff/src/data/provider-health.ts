// Provider health (#169): last successful indexed payment per registry provider
// plus a cheap, rate-limited endpoint probe. The probe is an unauthenticated GET
// with no payment header, so it never spends a payer wallet.
import type { ProviderHealth, ProviderProbeResult, StellarProviderHealthResponse } from "contracts";

export type ProviderHealthRegistry = {
  listProviders(): Promise<Array<{ id: string; endpoint: string }>>;
  lastSuccessfulPaymentTimes(): Promise<Map<string, string>>;
};

export type ProviderHealthServiceOptions = {
  registry?: ProviderHealthRegistry;
  fetchImpl?: typeof fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
};

export type ProviderHealthService = {
  getHealth(): Promise<StellarProviderHealthResponse>;
};

const DEFAULT_PROBE_INTERVAL_SEC = 60;
const DEFAULT_PROBE_TIMEOUT_MS = 3000;

const unprobed: ProviderProbeResult = {
  status: "unknown",
  checkedAt: null,
  latencyMs: null,
  httpStatus: null,
};

export const createBunProviderHealthRegistry = (): ProviderHealthRegistry => ({
  async listProviders() {
    const rows = await Bun.sql<Array<{ id: string; endpoint: string }>>`
      SELECT id, endpoint FROM providers ORDER BY provider_id ASC
    `;
    return rows.map((row) => ({ id: row.id, endpoint: row.endpoint }));
  },
  async lastSuccessfulPaymentTimes() {
    const rows = await Bun.sql<Array<{ provider_id: string; last_paid_at: Date | string }>>`
      SELECT provider_id, MAX(paid_at) AS last_paid_at
      FROM payments
      WHERE served_ok IS NOT FALSE
      GROUP BY provider_id
    `;
    const result = new Map<string, string>();
    for (const row of rows) {
      const iso =
        row.last_paid_at instanceof Date
          ? row.last_paid_at.toISOString()
          : new Date(row.last_paid_at).toISOString();
      result.set(row.provider_id, iso);
    }
    return result;
  },
});

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const value = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

function classifyStatus(httpStatus: number): ProviderProbeResult["status"] {
  if (httpStatus === 402 || (httpStatus >= 200 && httpStatus < 300)) return "ok";
  return "degraded";
}

export function createProviderHealthService(
  options: ProviderHealthServiceOptions = {},
): ProviderHealthService {
  const env = options.env ?? process.env;
  const registry = options.registry ?? createBunProviderHealthRegistry();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const enabled = env.BFF_PROVIDER_PROBE_ENABLED?.trim().toLowerCase() !== "false";
  const intervalSec = Math.max(
    1,
    parsePositiveInt(env.BFF_PROVIDER_PROBE_INTERVAL_SEC, DEFAULT_PROBE_INTERVAL_SEC),
  );
  const intervalMs = intervalSec * 1000;
  const timeoutMs = Math.max(
    1,
    parsePositiveInt(env.BFF_PROVIDER_PROBE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS),
  );

  const probeCache = new Map<string, { probedAtMs: number; result: ProviderProbeResult }>();
  const inFlight = new Map<string, Promise<ProviderProbeResult>>();

  const runProbe = async (provider: {
    id: string;
    endpoint: string;
  }): Promise<ProviderProbeResult> => {
    const startedAt = now();
    let parsed: URL;
    try {
      parsed = new URL(provider.endpoint);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        throw new Error("bad scheme");
    } catch {
      return {
        status: "degraded",
        checkedAt: new Date(startedAt).toISOString(),
        latencyMs: null,
        httpStatus: null,
      };
    }

    try {
      const response = await fetchImpl(parsed.toString(), {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const finishedAt = now();
      return {
        status: classifyStatus(response.status),
        checkedAt: new Date(finishedAt).toISOString(),
        latencyMs: Math.max(0, finishedAt - startedAt),
        httpStatus: response.status,
      };
    } catch {
      const finishedAt = now();
      return {
        status: "degraded",
        checkedAt: new Date(finishedAt).toISOString(),
        latencyMs: Math.max(0, finishedAt - startedAt),
        httpStatus: null,
      };
    }
  };

  const probeProvider = async (provider: { id: string; endpoint: string }) => {
    const at = now();
    const cached = probeCache.get(provider.id);
    if (cached && at - cached.probedAtMs < intervalMs) {
      return cached.result;
    }
    const existing = inFlight.get(provider.id);
    if (existing) return existing;
    const promise = runProbe(provider).finally(() => {
      inFlight.delete(provider.id);
    });
    inFlight.set(provider.id, promise);
    const result = await promise;
    probeCache.set(provider.id, { probedAtMs: now(), result });
    return result;
  };

  return {
    async getHealth(): Promise<StellarProviderHealthResponse> {
      const generatedAt = new Date(now()).toISOString();
      const base = {
        generatedAt,
        probe: { enabled, intervalSec },
      };
      // Fixture mode must not fabricate registry payment/probe facts.
      if (env.BFF_ANALYTICS_SOURCE?.trim() === "fixture") {
        return { ...base, source: "fixture", providers: [] };
      }

      const [providers, lastPayments] = await Promise.all([
        registry.listProviders(),
        registry.lastSuccessfulPaymentTimes(),
      ]);

      const entries: ProviderHealth[] = await Promise.all(
        providers.map(async (provider) => ({
          providerId: provider.id,
          lastSuccessfulPaymentAt: lastPayments.get(provider.id) ?? null,
          probe: enabled ? await probeProvider(provider) : unprobed,
        })),
      );

      return { ...base, source: "registry", providers: entries };
    },
  };
}

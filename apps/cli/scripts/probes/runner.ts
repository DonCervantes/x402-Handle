import type { ProbeStatus } from "contracts";

export interface ProbeWorkerProvider {
  id: string;
  endpoint: string;
  priceUsdc: number;
  ownerAccount: string;
  paymentAsset: string;
}

export interface ProbeWorkerResult {
  status: ProbeStatus;
  ok: boolean;
  mismatch: boolean;
  latencyMs: number | null;
  httpStatus: number | null;
  detail: string | null;
}

export interface ProbeWorkerRecord extends ProbeWorkerResult {
  providerId: string;
  probedAt: Date;
}

export interface ProbeWorkerDeps {
  listProviders(): Promise<ProbeWorkerProvider[]>;
  probe(provider: ProbeWorkerProvider): Promise<ProbeWorkerResult>;
  saveProbe(record: ProbeWorkerRecord): Promise<void>;
  /** Injected clock for deterministic tests. */
  now?: () => Date;
  /** Maximum endpoints probed in parallel (default 4). */
  concurrency?: number;
  onError?: (provider: ProbeWorkerProvider, error: unknown) => void;
}

export interface ProbePassSummary {
  providers: number;
  probed: number;
  ok: number;
  mismatches: number;
  errors: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedResult(error: unknown): ProbeWorkerResult {
  return {
    status: "network_error",
    ok: false,
    mismatch: false,
    latencyMs: null,
    httpStatus: null,
    detail: `probe worker error: ${errorMessage(error)}`,
  };
}

/**
 * Probes every registered provider endpoint once and appends the result via
 * `saveProbe`. Individual provider failures are isolated so one bad endpoint
 * cannot abort the rest of the pass.
 */
export async function runProbePass(deps: ProbeWorkerDeps): Promise<ProbePassSummary> {
  const providers = await deps.listProviders();
  const now = deps.now ?? (() => new Date());
  const summary: ProbePassSummary = {
    providers: providers.length,
    probed: 0,
    ok: 0,
    mismatches: 0,
    errors: 0,
  };

  const queue = [...providers];
  const workerCount = Math.max(
    1,
    Math.min(deps.concurrency ?? 4, providers.length === 0 ? 1 : providers.length),
  );

  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length > 0) {
      const provider = queue.shift();
      if (!provider) return;

      const probedAt = now();
      try {
        let result: ProbeWorkerResult;
        try {
          result = await deps.probe(provider);
        } catch (error) {
          result = failedResult(error);
        }
        await deps.saveProbe({
          providerId: provider.id,
          probedAt,
          ...result,
        });
        summary.probed += 1;
        if (result.ok) summary.ok += 1;
        if (result.mismatch) summary.mismatches += 1;
        if (!result.ok) summary.errors += 1;
      } catch (error) {
        summary.errors += 1;
        deps.onError?.(provider, error);
      }
    }
  });

  await Promise.all(workers);
  return summary;
}

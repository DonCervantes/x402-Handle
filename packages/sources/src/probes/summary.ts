import type { ProbeStatus, ProviderAvailability } from "contracts";
import { isMismatchStatus } from "./challenge";

export const DEFAULT_PROBE_WINDOW_HOURS = 24;

export interface ProbeSample {
  probedAt: Date | string;
  status: ProbeStatus;
  ok: boolean;
  mismatch: boolean;
  latencyMs: number | null;
  httpStatus: number | null;
}

export function emptyProviderAvailability(
  windowHours: number = DEFAULT_PROBE_WINDOW_HOURS,
): ProviderAvailability {
  return {
    windowHours,
    probeCount: 0,
    successCount: 0,
    uptimeRatio: 0,
    p50LatencyMs: null,
    p95LatencyMs: null,
    challengeMismatchCount: 0,
    lastProbeAt: null,
    lastSuccessAt: null,
    lastStatus: null,
    lastHttpStatus: null,
    lastLatencyMs: null,
  };
}

function timestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

/** Nearest-rank percentile; returns null when there are no samples. */
function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? null;
}

export function summarizeProbes(
  samples: readonly ProbeSample[],
  opts: { windowHours?: number } = {},
): ProviderAvailability {
  const windowHours = opts.windowHours ?? DEFAULT_PROBE_WINDOW_HOURS;
  if (samples.length === 0) return emptyProviderAvailability(windowHours);

  const chronological = samples
    .map((sample, index) => ({
      sample,
      index,
      timestamp: timestampMs(sample.probedAt),
    }))
    .sort((a, b) => a.timestamp - b.timestamp || a.index - b.index)
    .map((entry) => entry.sample);

  const latest = chronological[chronological.length - 1]!;
  const successes = chronological.filter((sample) => sample.ok);
  const latencies = successes
    .map((sample) => sample.latencyMs)
    .filter(
      (latency): latency is number => latency !== null && Number.isFinite(latency) && latency >= 0,
    )
    .map((latency) => Math.round(latency))
    .sort((a, b) => a - b);

  const challengeMismatchCount = chronological.filter(
    (sample) => sample.mismatch || isMismatchStatus(sample.status),
  ).length;
  const lastSuccess = [...chronological].reverse().find((sample) => sample.ok) ?? null;
  const probeCount = chronological.length;
  const successCount = successes.length;

  return {
    windowHours,
    probeCount,
    successCount,
    uptimeRatio: probeCount > 0 ? successCount / probeCount : 0,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    challengeMismatchCount,
    lastProbeAt: new Date(timestampMs(latest.probedAt)).toISOString(),
    lastSuccessAt: lastSuccess ? new Date(timestampMs(lastSuccess.probedAt)).toISOString() : null,
    lastStatus: latest.status,
    lastHttpStatus: latest.httpStatus,
    lastLatencyMs: latest.latencyMs,
  };
}

import type { ProbeStatus } from "contracts";
import type { FetchLike } from "../transport";
import {
  assertSafeFetchUrl,
  type HostResolver,
  probeUrlSafetyPolicy,
  UrlSafetyError,
  type UrlSafetyPolicy,
} from "../url-safety";
import { isMismatchStatus, matchProbeChallenge, parseProbeChallenge } from "./challenge";

export interface ProbeTargetProvider {
  endpoint: string;
  priceUsdc: number;
  ownerAccount: string;
  paymentAsset: string;
}

export interface ProbeResult {
  status: ProbeStatus;
  ok: boolean;
  mismatch: boolean;
  latencyMs: number | null;
  httpStatus: number | null;
  detail: string | null;
}

export interface ProbeEndpointOptions {
  policy?: UrlSafetyPolicy;
  resolver?: HostResolver;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

function elapsedMs(startedAt: number, nowMs: () => number): number {
  return Math.max(0, Math.round(nowMs() - startedAt));
}

function result(
  status: ProbeStatus,
  fields: {
    latencyMs: number | null;
    httpStatus: number | null;
    detail?: string | null;
  },
): ProbeResult {
  return {
    status,
    ok: status === "ok",
    mismatch: isMismatchStatus(status),
    latencyMs: fields.latencyMs,
    httpStatus: fields.httpStatus,
    detail: fields.detail ?? null,
  };
}

/**
 * Calls a provider endpoint without `X-PAYMENT` and expects HTTP 402 with a
 * challenge matching the registry (price, destination, asset). The URL is
 * validated through the shared SSRF guard before any network request.
 */
export async function probeProviderEndpoint(
  provider: ProbeTargetProvider,
  opts: ProbeEndpointOptions = {},
): Promise<ProbeResult> {
  const policy = opts.policy ?? probeUrlSafetyPolicy(opts.env);
  let safeUrl: URL;
  try {
    const safe = await assertSafeFetchUrl(provider.endpoint, {
      policy,
      resolver: opts.resolver,
    });
    safeUrl = safe.url;
  } catch (error) {
    const detail =
      error instanceof UrlSafetyError
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    return result("blocked_url", { latencyMs: null, httpStatus: null, detail });
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const nowMs = opts.nowMs ?? (() => performance.now());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = nowMs();

  try {
    let response: Response;
    try {
      response = await fetchFn(safeUrl, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      return result("network_error", {
        latencyMs: elapsedMs(startedAt, nowMs),
        httpStatus: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    if (response.status !== 402) {
      const latencyMs = elapsedMs(startedAt, nowMs);
      try {
        await response.body?.cancel();
      } catch {
        // Best-effort body cleanup; the response is discarded either way.
      }
      return result("http_error", {
        latencyMs,
        httpStatus: response.status,
        detail:
          response.status >= 300 && response.status < 400
            ? `Redirected response (${response.status}) is not a valid 402 challenge`
            : `Expected HTTP 402 challenge, received ${response.status}`,
      });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      return result("invalid_challenge", {
        latencyMs: elapsedMs(startedAt, nowMs),
        httpStatus: response.status,
        detail: `402 response body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    const latencyMs = elapsedMs(startedAt, nowMs);

    const challenge = parseProbeChallenge(payload);
    if (!challenge) {
      return result("invalid_challenge", {
        latencyMs,
        httpStatus: response.status,
        detail: "402 response body is not a valid x402-stellar challenge",
      });
    }

    const match = matchProbeChallenge(challenge, provider);
    if (!match.ok) {
      return result(match.status, {
        latencyMs,
        httpStatus: response.status,
        detail: match.detail,
      });
    }

    return result("ok", {
      latencyMs,
      httpStatus: response.status,
      detail: null,
    });
  } finally {
    clearTimeout(timer);
  }
}

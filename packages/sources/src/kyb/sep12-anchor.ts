// SEP-12 KYC API integration.
// https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0012.md
// En hackathon: stub. En mes 1-3: implementación completa.
//
// Outbound anchor requests go through the shared SSRF guard: https only,
// explicit host allowlist (`KYB_ALLOWED_HOSTS`), and private/reserved IPs
// blocked after DNS resolution.

import { type FetchLike, fetchWithRetry } from "../transport";
import {
  assertSafeFetchUrl,
  type HostResolver,
  kybUrlSafetyPolicy,
  type UrlSafetyPolicy,
} from "../url-safety";

export interface QuerySep12AnchorOptions {
  anchorBaseUrl: string;
  account: string;
  jwt: string;
  /** Inyectable en tests; por defecto usa `KYB_ALLOWED_HOSTS`. */
  policy?: UrlSafetyPolicy;
  resolver?: HostResolver;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}

export async function querySep12Anchor(opts: QuerySep12AnchorOptions) {
  const baseUrl = opts.anchorBaseUrl.replace(/\/+$/, "");
  const candidate = `${baseUrl}/customer?account=${encodeURIComponent(opts.account)}`;
  const policy = opts.policy ?? kybUrlSafetyPolicy();
  const { url } = await assertSafeFetchUrl(candidate, {
    policy,
    resolver: opts.resolver,
  });

  const res = await fetchWithRetry(
    url.toString(),
    {
      headers: { Authorization: `Bearer ${opts.jwt}` },
      redirect: "manual",
    },
    {
      retries: 0,
      timeoutMs: opts.timeoutMs ?? 5000,
      fetchFn: opts.fetchFn,
    },
  );
  if (!res.ok) return null;
  return await res.json();
}

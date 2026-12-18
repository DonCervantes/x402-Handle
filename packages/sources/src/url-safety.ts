// Shared SSRF guard for server-side outbound fetches (SEP-12 KYB anchors and
// provider availability probes). The policy combines three checks:
//
//   1. URL syntax: http(s) only, no embedded credentials, https by default.
//   2. Host allowlist: exact hosts or `*.example.com` wildcards. KYB fails
//      closed when the allowlist is empty; probes share the same env list.
//   3. Private/reserved IP block after DNS resolution (IPv4 + IPv6, including
//      IPv4-mapped IPv6, loopback, link-local, cloud metadata, RFC1918, etc.).
//
// Callers should also set `redirect: "manual"` (or "error") on fetch so a
// redirect cannot bypass the pre-flight validation.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type UrlSafetyErrorCode =
  | "invalid_url"
  | "unsupported_protocol"
  | "insecure_protocol"
  | "credentials_not_allowed"
  | "host_blocked"
  | "host_not_allowlisted"
  | "private_ip"
  | "dns_error";

export class UrlSafetyError extends Error {
  readonly code: UrlSafetyErrorCode;

  constructor(code: UrlSafetyErrorCode, message: string) {
    super(message);
    this.name = "UrlSafetyError";
    this.code = code;
  }
}

export type HostResolver = (hostname: string) => Promise<readonly string[]>;

export interface UrlSafetyPolicy {
  /** Require https (default true). */
  requireHttps?: boolean;
  /** Exact hosts or wildcard patterns such as `*.anchors.example`. */
  allowlist?: readonly string[];
  /** Reject everything when no allowlist entries exist (fail closed). */
  requireAllowlist?: boolean;
}

export interface SafeUrlResult {
  url: URL;
  hostname: string;
  addresses: string[];
}

const defaultResolver: HostResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

const IPV4_BLOCKED_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network / unspecified
  ["10.0.0.0", 8], // RFC1918
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // RFC1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function parseIpv4ToUint(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    numbers.push(value);
  }
  return numbers[0]! * 2 ** 24 + numbers[1]! * 2 ** 16 + numbers[2]! * 2 ** 8 + numbers[3]!;
}

function isIpv4UintPrivate(value: number): boolean {
  for (const [base, prefix] of IPV4_BLOCKED_CIDRS) {
    const baseValue = parseIpv4ToUint(base);
    if (baseValue === null) continue;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((value & mask) >>> 0 === (baseValue & mask) >>> 0) return true;
  }
  return false;
}

function parseIpv6Hextets(ip: string): number[] | null {
  let working = ip.trim().toLowerCase();
  if (working.startsWith("[") && working.endsWith("]")) {
    working = working.slice(1, -1);
  }
  const zoneIndex = working.indexOf("%");
  if (zoneIndex >= 0) working = working.slice(0, zoneIndex);

  // Convert an embedded IPv4 tail (e.g. ::ffff:127.0.0.1) into two hextets.
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4ToUint(working.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const high = ((ipv4 >>> 16) & 0xffff).toString(16);
    const low = (ipv4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColon = working.indexOf("::");
  let parts: string[];
  if (doubleColon >= 0) {
    if (working.indexOf("::", doubleColon + 1) >= 0) return null;
    const left = working.slice(0, doubleColon);
    const right = working.slice(doubleColon + 2);
    const leftParts = left ? left.split(":") : [];
    const rightParts = right ? right.split(":") : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 0) return null;
    parts = [...leftParts, ...Array<string>(missing).fill("0"), ...rightParts];
  } else {
    parts = working.split(":");
    if (parts.length !== 8) return null;
  }

  if (parts.length !== 8) return null;
  const hextets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isIpv6HextetsPrivate(hextets: number[]): boolean {
  const first = hextets[0] ?? 0;
  const second = hextets[1] ?? 0;

  const allZero = hextets.every((hextet) => hextet === 0);
  if (allZero) return true; // ::

  const loopback = hextets.slice(0, 7).every((hextet) => hextet === 0) && hextets[7] === 1;
  if (loopback) return true; // ::1

  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses.
  const firstFiveZero = hextets.slice(0, 5).every((hextet) => hextet === 0);
  if (firstFiveZero && (hextets[5] === 0xffff || hextets[5] === 0)) {
    const embedded = (((hextets[6] ?? 0) << 16) | (hextets[7] ?? 0)) >>> 0;
    if (isIpv4UintPrivate(embedded)) return true;
    if (hextets[5] === 0) return true; // IPv4-compatible range is reserved
  }

  // Unique local fc00::/7
  if ((first & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((first & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((first & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (first === 0x2001 && second === 0x0db8) return true;
  // Deprecated site-local fec0::/10
  if ((first & 0xffc0) === 0xfec0) return true;
  // NAT64 well-known prefix 64:ff9b::/96 with a private embedded IPv4.
  if (first === 0x0064 && second === 0xff9b) {
    const prefixZero = hextets.slice(2, 6).every((hextet) => hextet === 0);
    if (prefixZero) {
      const embedded = (((hextets[6] ?? 0) << 16) | (hextets[7] ?? 0)) >>> 0;
      if (isIpv4UintPrivate(embedded)) return true;
    }
  }

  return false;
}

export function isPrivateIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed) return false;
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const withoutZone = unbracketed.includes("%")
    ? unbracketed.slice(0, unbracketed.indexOf("%"))
    : unbracketed;
  const family = isIP(withoutZone);
  if (family === 4) {
    const value = parseIpv4ToUint(withoutZone);
    return value !== null && isIpv4UintPrivate(value);
  }
  if (family === 6) {
    const hextets = parseIpv6Hextets(withoutZone);
    return hextets !== null && isIpv6HextetsPrivate(hextets);
  }
  return false;
}

export function normalizeHostname(hostname: string): string {
  const withoutBrackets =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return withoutBrackets.trim().toLowerCase().replace(/\.$/, "");
}

export function parseHostAllowlist(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const entries = raw
    .split(/[,\s]+/)
    .map((entry) => normalizeHostname(entry))
    .filter(Boolean);
  return [...new Set(entries)];
}

export function isHostAllowlisted(hostname: string, allowlist: readonly string[]): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  for (const rawEntry of allowlist) {
    const entry = normalizeHostname(rawEntry);
    if (!entry) continue;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1); // ".example.com"
      if (suffix.length > 1 && host.endsWith(suffix) && host.length > suffix.length) {
        return true;
      }
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return true;
  }
  if (host === "metadata" || host === "instance-data") return true;
  return false;
}

export async function assertSafeFetchUrl(
  rawUrl: string,
  opts: {
    policy?: UrlSafetyPolicy;
    resolver?: HostResolver;
  } = {},
): Promise<SafeUrlResult> {
  const policy = opts.policy ?? {};
  const requireHttps = policy.requireHttps ?? true;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UrlSafetyError("invalid_url", "URL is not valid");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UrlSafetyError("unsupported_protocol", `Unsupported protocol: ${url.protocol}`);
  }
  if (requireHttps && url.protocol !== "https:") {
    throw new UrlSafetyError("insecure_protocol", "Only https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new UrlSafetyError("credentials_not_allowed", "URL credentials are not allowed");
  }

  const hostname = normalizeHostname(url.hostname);
  if (isBlockedHostname(hostname)) {
    throw new UrlSafetyError("host_blocked", `Host is blocked: ${hostname}`);
  }

  const allowlist = policy.allowlist ?? [];
  if (policy.requireAllowlist && allowlist.length === 0) {
    throw new UrlSafetyError("host_not_allowlisted", "No host allowlist configured");
  }
  if (allowlist.length > 0 && !isHostAllowlisted(hostname, allowlist)) {
    throw new UrlSafetyError("host_not_allowlisted", `Host is not allowlisted: ${hostname}`);
  }

  let addresses: string[];
  if (isIP(hostname) !== 0) {
    addresses = [hostname];
  } else {
    try {
      const resolved = await (opts.resolver ?? defaultResolver)(hostname);
      addresses = resolved.map((address) => address.trim()).filter(Boolean);
    } catch (error) {
      throw new UrlSafetyError(
        "dns_error",
        `DNS resolution failed for ${hostname}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (addresses.length === 0) {
      throw new UrlSafetyError("dns_error", `DNS resolution returned no addresses for ${hostname}`);
    }
  }

  for (const address of addresses) {
    const clean = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
    if (isIP(clean.includes("%") ? clean.slice(0, clean.indexOf("%")) : clean) === 0) {
      throw new UrlSafetyError("dns_error", `Resolver returned invalid IP address: ${address}`);
    }
    if (isPrivateIp(clean)) {
      throw new UrlSafetyError("private_ip", `Private/reserved IP is blocked: ${address}`);
    }
  }

  return { url, hostname, addresses };
}

/**
 * SEP-12 anchors must be https and explicitly allowlisted via
 * `KYB_ALLOWED_HOSTS`; missing configuration fails closed.
 */
export function kybUrlSafetyPolicy(env: NodeJS.ProcessEnv = process.env): UrlSafetyPolicy {
  return {
    requireHttps: true,
    allowlist: parseHostAllowlist(env.KYB_ALLOWED_HOSTS),
    requireAllowlist: true,
  };
}

/**
 * Probes use the same private-IP and host-allowlist rules as KYB:
 * `PROBE_ALLOWED_HOSTS` if provided, otherwise the shared `KYB_ALLOWED_HOSTS`;
 * missing configuration fails closed.
 */
export function probeUrlSafetyPolicy(env: NodeJS.ProcessEnv = process.env): UrlSafetyPolicy {
  const probeAllowlist = parseHostAllowlist(env.PROBE_ALLOWED_HOSTS);
  const allowlist =
    probeAllowlist.length > 0 ? probeAllowlist : parseHostAllowlist(env.KYB_ALLOWED_HOSTS);
  return {
    requireHttps: true,
    allowlist,
    requireAllowlist: true,
  };
}

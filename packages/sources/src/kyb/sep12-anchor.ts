// SEP-12 KYC API integration.
// https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0012.md
// Fetches are restricted to https anchor hosts in SEP12_ANCHOR_ALLOWED_HOSTS
// whose DNS answers are public (no loopback/link-local/private targets).

import { lookup } from "node:dns/promises";

export const SEP12_ALLOWED_HOSTS_ENV = "SEP12_ANCHOR_ALLOWED_HOSTS";
export const SEP12_DEFAULT_TIMEOUT_MS = 10_000;
export const SEP12_MAX_RESPONSE_BYTES = 1_000_000;

export type ResolveHost = (hostname: string) => Promise<Array<{ address: string } | string>>;

const defaultResolveHost: ResolveHost = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isBlockedIpv4([a, b, c]: number[]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function parseIpv6(raw: string): number[] | null {
  let ip = raw.toLowerCase();
  const zoneIndex = ip.indexOf("%");
  if (zoneIndex >= 0) ip = ip.slice(0, zoneIndex);

  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (segment: string): number[] =>
    segment === ""
      ? []
      : segment
          .split(":")
          .map((group) =>
            /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN,
          );
  const head = parseGroups(halves[0]);
  const rest = halves.length === 2 ? parseGroups(halves[1]) : [];
  if ([...head, ...rest].some((n) => Number.isNaN(n))) return null;
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    return [...head, ...Array<number>(missing).fill(0), ...rest];
  }
  return head.length === 8 ? head : null;
}

function isBlockedIpv6(groups: number[]): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = groups;
  // ::/96 (unspecified, loopback, IPv4-compatible).
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }
  // ::ffff:0:0/96 IPv4-mapped.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isBlockedIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  }
  // 64:ff9b::/96 NAT64.
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isBlockedIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  }
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((h0 & 0xff00) === 0xff00) return true; // multicast
  if (h0 === 0x2001 && h1 === 0x0db8) return true; // documentation
  if (h0 === 0x2001 && h1 === 0x0000) return true; // Teredo
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // discard
  return false;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "");
}

export function isBlockedIp(ip: string): boolean {
  const v4 = parseIpv4(ip);
  if (v4) return isBlockedIpv4(v4);
  const v6 = parseIpv6(stripBrackets(ip));
  if (v6) return isBlockedIpv6(v6);
  return true;
}

function allowedHosts(): Set<string> {
  const raw = process.env[SEP12_ALLOWED_HOSTS_ENV] ?? "";
  return new Set(
    raw
      .split(",")
      .map((host) => stripBrackets(host.trim().toLowerCase()))
      .filter(Boolean),
  );
}

export function validateSep12AnchorUrl(anchorBaseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(anchorBaseUrl);
  } catch {
    throw new Error("Invalid SEP-12 anchor URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("SEP-12 anchor URL must use https");
  }
  if (url.username || url.password) {
    throw new Error("SEP-12 anchor URL must not include credentials");
  }
  const hostname = stripBrackets(url.hostname.toLowerCase());
  const allowed = allowedHosts();
  if (allowed.size === 0) {
    throw new Error(`No SEP-12 anchor hosts allowed; set ${SEP12_ALLOWED_HOSTS_ENV}`);
  }
  if (!allowed.has(hostname)) {
    throw new Error(`SEP-12 anchor host not allowed: ${hostname}`);
  }
  return url;
}

async function assertPublicHost(hostname: string, resolveHost: ResolveHost): Promise<void> {
  let resolved: Array<{ address: string } | string>;
  try {
    resolved = await resolveHost(hostname);
  } catch {
    throw new Error(`SEP-12 anchor host could not be resolved: ${hostname}`);
  }
  const addresses = resolved.map((entry) => (typeof entry === "string" ? entry : entry.address));
  if (addresses.length === 0) {
    throw new Error(`SEP-12 anchor host has no DNS records: ${hostname}`);
  }
  for (const address of addresses) {
    if (isBlockedIp(address)) {
      throw new Error(`SEP-12 anchor host ${hostname} resolves to a blocked address: ${address}`);
    }
  }
}

async function readJsonWithLimit(res: Response, maxBytes: number): Promise<unknown> {
  const contentLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`SEP-12 anchor response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) {
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`SEP-12 anchor response exceeds ${maxBytes} bytes`);
    }
    return JSON.parse(text);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`SEP-12 anchor response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged));
}

export async function querySep12Anchor(opts: {
  anchorBaseUrl: string;
  account: string;
  jwt: string;
  timeoutMs?: number;
  resolveHost?: ResolveHost;
}): Promise<unknown> {
  const url = validateSep12AnchorUrl(opts.anchorBaseUrl);
  const hostname = stripBrackets(url.hostname.toLowerCase());
  await assertPublicHost(hostname, opts.resolveHost ?? defaultResolveHost);

  url.pathname = `${url.pathname.replace(/\/+$/, "")}/customer`;
  url.searchParams.set("account", opts.account);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? SEP12_DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${opts.jwt}` },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await readJsonWithLimit(res, SEP12_MAX_RESPONSE_BYTES);
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(
        `SEP-12 anchor request timed out after ${opts.timeoutMs ?? SEP12_DEFAULT_TIMEOUT_MS}ms`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

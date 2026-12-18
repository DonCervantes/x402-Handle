import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  isBlockedIp,
  querySep12Anchor,
  SEP12_ALLOWED_HOSTS_ENV,
  SEP12_MAX_RESPONSE_BYTES,
  validateSep12AnchorUrl,
} from "../../src/kyb/sep12-anchor";

const originalFetch = globalThis.fetch;
let previousAllowedHosts: string | undefined;

beforeEach(() => {
  previousAllowedHosts = process.env[SEP12_ALLOWED_HOSTS_ENV];
  process.env[SEP12_ALLOWED_HOSTS_ENV] = "anchor.example.com,api.anchor.test";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousAllowedHosts === undefined) {
    delete process.env[SEP12_ALLOWED_HOSTS_ENV];
  } else {
    process.env[SEP12_ALLOWED_HOSTS_ENV] = previousAllowedHosts;
  }
});

const publicResolve = async () => [{ address: "93.184.216.34" }];

describe("SEP-12 anchor URL and DNS validation", () => {
  test("fetches allowed https host resolving to a public IP", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({ status: "approved" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await querySep12Anchor({
      anchorBaseUrl: "https://anchor.example.com/sep12/",
      account: "GABC123",
      jwt: "jwt-token",
      resolveHost: publicResolve,
    });

    expect(result).toEqual({ status: "approved" });
    expect(capturedUrl).toBe("https://anchor.example.com/sep12/customer?account=GABC123");
    expect(capturedInit?.redirect).toBe("error");
    expect((capturedInit?.headers as Record<string, string>).Authorization).toBe(
      "Bearer jwt-token",
    );
  });

  test("rejects non-https URLs before resolving or fetching", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}");
    }) as unknown as typeof fetch;

    await expect(
      querySep12Anchor({
        anchorBaseUrl: "http://anchor.example.com",
        account: "GABC",
        jwt: "jwt",
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow(/https/);
    expect(fetchCalled).toBe(false);
  });

  test("rejects hosts outside the allowlist and requires the env allowlist", async () => {
    await expect(
      querySep12Anchor({
        anchorBaseUrl: "https://evil.example.com",
        account: "GABC",
        jwt: "jwt",
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow(/not allowed/);

    delete process.env[SEP12_ALLOWED_HOSTS_ENV];
    expect(() => validateSep12AnchorUrl("https://anchor.example.com")).toThrow(
      /SEP12_ANCHOR_ALLOWED_HOSTS/,
    );
  });

  test("rejects credentials in the anchor URL", () => {
    expect(() => validateSep12AnchorUrl("https://user:pass@anchor.example.com")).toThrow(
      /credentials/,
    );
  });

  test("blocks private, loopback, link-local, and mapped addresses after DNS", async () => {
    const blocked = [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.5",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
    ];
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}");
    }) as unknown as typeof fetch;

    for (const address of blocked) {
      await expect(
        querySep12Anchor({
          anchorBaseUrl: "https://anchor.example.com",
          account: "GABC",
          jwt: "jwt",
          resolveHost: async () => [{ address }],
        }),
      ).rejects.toThrow(/blocked address/);
    }
    expect(fetchCalled).toBe(false);
  });

  test("rejects when any DNS answer is private and allows public IPv6", async () => {
    await expect(
      querySep12Anchor({
        anchorBaseUrl: "https://anchor.example.com",
        account: "GABC",
        jwt: "jwt",
        resolveHost: async () => [{ address: "93.184.216.34" }, { address: "10.0.0.1" }],
      }),
    ).rejects.toThrow(/blocked address/);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    const result = await querySep12Anchor({
      anchorBaseUrl: "https://api.anchor.test",
      account: "GABC",
      jwt: "jwt",
      resolveHost: async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946" }],
    });
    expect(result).toEqual({ ok: true });
  });

  test("classifies IP addresses directly", () => {
    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedIp("0.0.0.0")).toBe(true);
    expect(isBlockedIp("::")).toBe(true);
    expect(isBlockedIp("not-an-ip")).toBe(true);
  });
});

describe("SEP-12 fetch limits", () => {
  test("times out a hanging request", async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("request aborted"));
        });
      })) as unknown as typeof fetch;

    await expect(
      querySep12Anchor({
        anchorBaseUrl: "https://anchor.example.com",
        account: "GABC",
        jwt: "jwt",
        timeoutMs: 20,
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow(/timed out/);
  });

  test("rejects an oversized response body", async () => {
    const body = "a".repeat(SEP12_MAX_RESPONSE_BYTES + 1);
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;

    await expect(
      querySep12Anchor({
        anchorBaseUrl: "https://anchor.example.com",
        account: "GABC",
        jwt: "jwt",
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow(/exceeds/);
  });

  test("returns null for non-2xx responses", async () => {
    globalThis.fetch = (async () =>
      new Response("nope", { status: 404 })) as unknown as typeof fetch;

    const result = await querySep12Anchor({
      anchorBaseUrl: "https://anchor.example.com",
      account: "GABC",
      jwt: "jwt",
      resolveHost: publicResolve,
    });
    expect(result).toBeNull();
  });
});

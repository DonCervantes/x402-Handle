import { describe, expect, test } from "bun:test";
import {
  UrlSafetyError,
  assertSafeFetchUrl,
  isHostAllowlisted,
  isPrivateIp,
  kybUrlSafetyPolicy,
  parseHostAllowlist,
  probeUrlSafetyPolicy,
} from "../src/url-safety";

const publicResolver = async () => ["93.184.216.34"];

describe("isPrivateIp", () => {
  test("blocks loopback, RFC1918, CGNAT, link-local/metadata and reserved IPv4 ranges", () => {
    for (const ip of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.10",
      "192.0.2.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  test("allows public IPv4 addresses", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34"]) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });

  test("blocks IPv6 loopback, unique-local, link-local, multicast and IPv4-mapped private IPs", () => {
    for (const ip of [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "2001:db8::1",
    ]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  test("allows public IPv6 addresses", () => {
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateIp("::ffff:8.8.8.8")).toBe(false);
  });
});

describe("host allowlist helpers", () => {
  test("parses comma/whitespace-separated lowercase hosts", () => {
    expect(parseHostAllowlist("API.Example.com, *.anchors.example  localhost.")).toEqual([
      "api.example.com",
      "*.anchors.example",
      "localhost",
    ]);
  });

  test("matches exact hosts and wildcard subdomains only", () => {
    expect(isHostAllowlisted("api.example.com", ["api.example.com"])).toBe(true);
    expect(isHostAllowlisted("evil-api.example.com", ["api.example.com"])).toBe(false);
    expect(isHostAllowlisted("a.anchors.example", ["*.anchors.example"])).toBe(true);
    expect(isHostAllowlisted("anchors.example", ["*.anchors.example"])).toBe(false);
    expect(isHostAllowlisted("a.b.anchors.example", ["*.anchors.example"])).toBe(true);
  });
});

describe("assertSafeFetchUrl", () => {
  test("accepts an https allowlisted host resolving to a public IP", async () => {
    const result = await assertSafeFetchUrl("https://api.example.com/rate", {
      policy: { allowlist: ["api.example.com"], requireAllowlist: true },
      resolver: publicResolver,
    });
    expect(result.hostname).toBe("api.example.com");
    expect(result.addresses).toEqual(["93.184.216.34"]);
  });

  test("rejects http when https is required", async () => {
    await expect(
      assertSafeFetchUrl("http://api.example.com/rate", {
        policy: { allowlist: ["api.example.com"], requireAllowlist: true, requireHttps: true },
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: "insecure_protocol" } satisfies Partial<UrlSafetyError>);
  });

  test("rejects embedded credentials", async () => {
    await expect(
      assertSafeFetchUrl("https://user:pass@api.example.com/rate", {
        policy: { allowlist: ["api.example.com"], requireAllowlist: true },
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: "credentials_not_allowed" });
  });

  test("rejects hosts outside the allowlist", async () => {
    await expect(
      assertSafeFetchUrl("https://evil.example.com/rate", {
        policy: { allowlist: ["api.example.com"], requireAllowlist: true },
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: "host_not_allowlisted" });
  });

  test("fails closed when allowlist is required but empty", async () => {
    await expect(
      assertSafeFetchUrl("https://api.example.com/rate", {
        policy: { allowlist: [], requireAllowlist: true },
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: "host_not_allowlisted" });
  });

  test("rejects private IPs returned by DNS even for allowlisted hosts", async () => {
    await expect(
      assertSafeFetchUrl("https://api.example.com/rate", {
        policy: { allowlist: ["api.example.com"], requireAllowlist: true },
        resolver: async () => ["93.184.216.34", "169.254.169.254"],
      }),
    ).rejects.toMatchObject({ code: "private_ip" });
  });

  test("rejects localhost and metadata-like hostnames before DNS", async () => {
    for (const host of ["localhost", "foo.localhost", "metadata", "service.internal"]) {
      await expect(
        assertSafeFetchUrl(`https://${host}/`, {
          policy: {},
          resolver: publicResolver,
        }),
      ).rejects.toMatchObject({ code: "host_blocked" });
    }
  });

  test("rejects private IP literals", async () => {
    await expect(
      assertSafeFetchUrl("https://169.254.169.254/latest/meta-data", {
        policy: {},
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: "private_ip" });
  });

  test("rejects DNS errors", async () => {
    await expect(
      assertSafeFetchUrl("https://api.example.com/rate", {
        policy: { allowlist: ["api.example.com"], requireAllowlist: true },
        resolver: async () => {
          throw new Error("NXDOMAIN");
        },
      }),
    ).rejects.toMatchObject({ code: "dns_error" });
  });
});

describe("environment policies", () => {
  test("KYB fails closed when KYB_ALLOWED_HOSTS is missing", () => {
    const policy = kybUrlSafetyPolicy({} as NodeJS.ProcessEnv);
    expect(policy.requireHttps).toBe(true);
    expect(policy.requireAllowlist).toBe(true);
    expect(policy.allowlist).toEqual([]);
  });

  test("probe policy shares the KYB allowlist and also fails closed", () => {
    const env = { KYB_ALLOWED_HOSTS: "api.example.com,*.providers.example" } as NodeJS.ProcessEnv;
    expect(probeUrlSafetyPolicy(env)).toEqual({
      requireHttps: true,
      allowlist: ["api.example.com", "*.providers.example"],
      requireAllowlist: true,
    });
    expect(probeUrlSafetyPolicy({} as NodeJS.ProcessEnv).requireAllowlist).toBe(true);
  });

  test("PROBE_ALLOWED_HOSTS overrides the shared allowlist when explicitly set", () => {
    const env = {
      KYB_ALLOWED_HOSTS: "kyb.example.com",
      PROBE_ALLOWED_HOSTS: "probe.example.com",
    } as NodeJS.ProcessEnv;
    expect(probeUrlSafetyPolicy(env).allowlist).toEqual(["probe.example.com"]);
  });
});

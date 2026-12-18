import { afterEach, describe, expect, test } from "bun:test";
import { querySep12Anchor } from "../src/kyb/sep12-anchor";

const originalKybAllowed = process.env.KYB_ALLOWED_HOSTS;

afterEach(() => {
  if (originalKybAllowed === undefined) delete process.env.KYB_ALLOWED_HOSTS;
  else process.env.KYB_ALLOWED_HOSTS = originalKybAllowed;
});

describe("SEP-12 anchor SSRF guard", () => {
  test("fails closed when KYB_ALLOWED_HOSTS is missing", async () => {
    delete process.env.KYB_ALLOWED_HOSTS;
    let called = false;
    await expect(
      querySep12Anchor({
        anchorBaseUrl: "https://anchor.example.com",
        account: `G${"A".repeat(55)}`,
        jwt: "jwt",
        resolver: async () => ["93.184.216.34"],
        fetchFn: async () => {
          called = true;
          return new Response("{}");
        },
      }),
    ).rejects.toMatchObject({ code: "host_not_allowlisted" });
    expect(called).toBe(false);
  });

  test("rejects private IPs returned by DNS", async () => {
    let called = false;
    await expect(
      querySep12Anchor({
        anchorBaseUrl: "https://anchor.example.com",
        account: `G${"A".repeat(55)}`,
        jwt: "jwt",
        policy: { requireHttps: true, allowlist: ["anchor.example.com"], requireAllowlist: true },
        resolver: async () => ["169.254.169.254"],
        fetchFn: async () => {
          called = true;
          return new Response("{}");
        },
      }),
    ).rejects.toMatchObject({ code: "private_ip" });
    expect(called).toBe(false);
  });

  test("allows an allowlisted https host resolving to a public IP and uses manual redirects", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const response = await querySep12Anchor({
      anchorBaseUrl: "https://anchor.example.com/",
      account: `G${"A".repeat(55)}`,
      jwt: "jwt-token",
      policy: { requireHttps: true, allowlist: ["anchor.example.com"], requireAllowlist: true },
      resolver: async () => ["93.184.216.34"],
      fetchFn: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ id: "customer-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(response).toEqual({ id: "customer-1" });
    expect(calls[0]?.url).toStartWith("https://anchor.example.com/customer?account=");
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer jwt-token");
  });
});

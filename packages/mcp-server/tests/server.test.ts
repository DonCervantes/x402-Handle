import { describe, expect, test } from "bun:test";

import { createHandleMcpServer } from "../src/server";

const provider = {
  id: "contract/1",
  contractId: "contract",
  providerId: 1,
  name: "FX Rates",
  endpoint: "http://provider.test/api/rate",
  priceUsdc: 0.005,
  ownerAccount: "GOWNER",
  paymentAsset: "USDC",
  category: "fx",
  active: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: null,
};

const challenge = {
  version: "x402-stellar-1",
  network: "testnet",
  destination: `G${"B".repeat(55)}`,
  amount: "0.005",
  asset: {
    code: "USDC",
    issuer: `G${"C".repeat(55)}`,
  },
  memo: "handle-test",
  expires_at: "2099-01-01T00:00:00.000Z",
};

describe("handle MCP tools", () => {
  test("discovers ranked providers with trust score breakdown", async () => {
    const server = createHandleMcpServer({
      secret: "SSECRET",
      bffUrl: "http://bff.test",
      dailyBudgetUsdc: 1,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/stellar/recommend")) {
          return Response.json([
            {
              provider,
              trustScore: 91,
              matchScore: 0.95,
              reasons: ["high_trust_score", "category_match"],
            },
          ]);
          expect(
            await server.callTool("handle_receipts", {
              since: "2026-01-01T12:00:00.000Z",
            }),
          ).toHaveLength(1);
          expect(
            await server.callTool("handle_receipts", {
              since: "2026-01-01T12:00:01.000Z",
            }),
          ).toEqual([]);
        }
        if (url.includes("/intelligence")) {
          return Response.json({
            provider,
            kyb: { status: "verified" },
            financial: {
              volume30dUsdc: 100,
              paymentCount30d: 20,
              uniquePayers30d: 10,
              lastPaymentAt: null,
            },
            trustScore: {
              score: 91,
              components: {
                age: 0.9,
                volume: 0.8,
                kyb: 1,
                claims: 0.7,
                recency: 0.95,
              },
              weights: {
                age: 0.15,
                volume: 0.3,
                kyb: 0.3,
                claims: 0.15,
                recency: 0.1,
              },
              computedAt: "2026-01-01T00:00:00.000Z",
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await server.callTool("handle_discover", {
      category: "fx",
      max_price: 0.01,
    });

    expect(result).toEqual([
      {
        provider,
        trustScore: {
          score: 91,
          components: {
            age: 0.9,
            volume: 0.8,
            kyb: 1,
            claims: 0.7,
            recency: 0.95,
          },
          weights: {
            age: 0.15,
            volume: 0.3,
            kyb: 0.3,
            claims: 0.15,
            recency: 0.1,
          },
          computedAt: "2026-01-01T00:00:00.000Z",
        },
        matchScore: 0.95,
        reasons: ["high_trust_score", "category_match"],
      },
    ]);
  });

  test("quotes a provider without paying", async () => {
    const server = createHandleMcpServer({
      secret: "SSECRET",
      bffUrl: "http://bff.test",
      dailyBudgetUsdc: 1,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/stellar/providers/")) {
          return Response.json(provider);
        }
        if (url.includes("/api/rate")) {
          return new Response(JSON.stringify(challenge), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await server.callTool("handle_quote", {
      provider_id: provider.id,
      params: { pair: "EUR/USD" },
    });

    expect(result).toEqual(challenge);
  });

  test("enforces per-call max and daily budget, then records receipts", async () => {
    let payCalls = 0;
    const server = createHandleMcpServer({
      secret: "SSECRET",
      bffUrl: "http://bff.test",
      dailyBudgetUsdc: 0.005,
      now: () => new Date("2026-01-01T12:00:00.000Z"),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/stellar/providers/")) {
          return Response.json(provider);
        }
        if (url.includes("/api/rate")) {
          return new Response(JSON.stringify(challenge), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      payImpl: async () => {
        payCalls += 1;
        return {
          response: new Response(JSON.stringify({ rate: 1.08 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
          data: { rate: 1.08 },
          payment: {
            txHash: `tx-${payCalls}`,
            amount: "0.005",
            memo: "handle-test",
            destination: `G${"B".repeat(55)}`,
          },
          elapsedMs: 10,
        };
      },
    });

    await expect(
      server.callTool("handle_pay_and_call", {
        provider_id: provider.id,
        params: { pair: "EUR/USD" },
        max_usdc: 0.001,
      }),
    ).rejects.toThrow("exceeds max_usdc");

    expect(payCalls).toBe(0);

    await server.callTool("handle_pay_and_call", {
      provider_id: provider.id,
      params: { pair: "EUR/USD" },
      max_usdc: 0.01,
    });

    await expect(
      server.callTool("handle_pay_and_call", {
        provider_id: provider.id,
        params: { pair: "EUR/USD" },
        max_usdc: 0.01,
      }),
    ).rejects.toThrow("daily budget");

    expect(payCalls).toBe(1);
    expect(await server.callTool("handle_receipts", {})).toEqual([
      {
        providerId: provider.id,
        txHash: "tx-1",
        amountUsdc: "0.005",
        memo: "handle-test",
        destination: `G${"B".repeat(55)}`,
        paidAt: "2026-01-01T12:00:00.000Z",
      },
    ]);
  });

  test("handles MCP tool calls and errors", async () => {
    const server = createHandleMcpServer({
      secret: "SSECRET",
      bffUrl: "http://bff.test",
      dailyBudgetUsdc: 1,
      fetchImpl: async () => Response.json([]),
    });

    const response = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "handle_discover",
        arguments: {},
      },
    });

    expect(response).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text" }],
        isError: false,
      },
    });
  });
});

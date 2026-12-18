import { expect, test } from "bun:test";
import { resolve } from "node:path";

import { createHandleMcpServer } from "../src/server";

const agentSecret = process.env.HANDLE_E2E_AGENT_SECRET;
const providerPublic = process.env.HANDLE_E2E_PROVIDER_PUBLIC;
const shouldRun = Boolean(agentSecret && providerPublic);

test.skipIf(!shouldRun)(
  "pays and calls apps/demo-provider on Stellar Testnet",
  async () => {
    if (!agentSecret || !providerPublic) return;

    const repoRoot = resolve(import.meta.dir, "../../../");
    const providerPort = 54000 + Math.floor(Math.random() * 1000);
    const providerProcess = Bun.spawn(["bun", "src/index.ts"], {
      cwd: resolve(repoRoot, "apps/demo-provider"),
      env: {
        ...process.env,
        DEMO_PROVIDER_PUBLIC: providerPublic,
        DEMO_PROVIDER_PORT: String(providerPort),
        STELLAR_NETWORK: "testnet",
        REGISTRY_CONTRACT_ID: "",
      },
      stdout: "ignore",
      stderr: "ignore",
    });

    try {
      await waitForProvider(`http://127.0.0.1:${providerPort}/health`);

      const providerId = "e2e/1";
      const provider = {
        id: providerId,
        contractId: "e2e",
        providerId: 1,
        name: "Demo FX",
        endpoint: `http://127.0.0.1:${providerPort}/api/rate`,
        priceUsdc: 0.005,
        ownerAccount: providerPublic,
        paymentAsset: "USDC",
        category: "fx",
        active: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: null,
      };
      const bff = Bun.serve({
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === `/stellar/providers/${encodeURIComponent(providerId)}`) {
            return Response.json(provider);
          }
          return new Response("Not Found", { status: 404 });
        },
      });

      try {
        const server = createHandleMcpServer({
          secret: agentSecret,
          network: "testnet",
          bffUrl: `http://127.0.0.1:${bff.port}`,
          dailyBudgetUsdc: 1,
        });
        const result = await server.callTool("handle_pay_and_call", {
          provider_id: providerId,
          params: { pair: "EUR/USD" },
          max_usdc: 0.01,
        });

        expect(result).toMatchObject({
          data: {
            pair: "EUR/USD",
            provider: "flovia-demo-fx",
          },
          receipt: {
            providerId,
            amountUsdc: "0.005",
          },
        });
        expect(await server.callTool("handle_receipts", {})).toHaveLength(1);
      } finally {
        bff.stop(true);
      }
    } finally {
      providerProcess.kill();
      await providerProcess.exited;
    }
  },
);

async function waitForProvider(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await Bun.sleep(50);
  }
  throw new Error(`Demo provider did not start at ${url}`);
}

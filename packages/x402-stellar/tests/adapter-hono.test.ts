import { Hono } from "hono";
import { x402Stellar } from "../src/server";
import {
  runAdapterConformance,
  type ConformanceConfig,
  type ConformanceResponse,
} from "./conformance";

runAdapterConformance("Hono", (config: ConformanceConfig) => {
  const app = new Hono();
  app.use("/api/*", x402Stellar(config));
  app.get("/api/rate", (c) => {
    const payment = (c as any).get("x402Payment") as { txHash?: string } | undefined;
    return c.json({ ok: true, txHash: payment?.txHash });
  });

  return {
    async request(headers: Record<string, string>): Promise<ConformanceResponse> {
      const res = await app.request("/api/rate", { headers });
      const collected: Record<string, string> = {};
      res.headers.forEach((value, name) => {
        collected[name.toLowerCase()] = value;
      });
      const body = (await res.json()) as Record<string, unknown>;
      return { status: res.status, headers: collected, body };
    },
  };
});

import { withX402 } from "../src/adapters/next";
import {
  runAdapterConformance,
  type ConformanceConfig,
  type ConformanceResponse,
} from "./conformance";

runAdapterConformance("Next.js App Router", (config: ConformanceConfig) => {
  const route = withX402((_request: Request, context: unknown) => {
    const paid = (context as { x402Payment?: { txHash?: string } }).x402Payment;
    return Response.json({ ok: true, txHash: paid?.txHash });
  }, config);

  return {
    async request(headers: Record<string, string>): Promise<ConformanceResponse> {
      const res = await route(new Request("http://provider.local/api/rate", { headers }), {});
      const collected: Record<string, string> = {};
      res.headers.forEach((value, name) => {
        collected[name.toLowerCase()] = value;
      });
      const body = (await res.json()) as Record<string, unknown>;
      return { status: res.status, headers: collected, body };
    },
  };
});

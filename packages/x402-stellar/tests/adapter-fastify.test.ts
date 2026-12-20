import {
  x402Fastify,
  type FastifyX402Request,
  type FastifyX402Reply,
} from "../src/adapters/fastify";
import {
  runAdapterConformance,
  type ConformanceConfig,
  type ConformanceResponse,
} from "./conformance";

runAdapterConformance("Fastify", (config: ConformanceConfig) => {
  const preHandler = x402Fastify(config);

  return {
    async request(headers: Record<string, string>): Promise<ConformanceResponse> {
      const responseHeaders: Record<string, string> = {};
      const req: FastifyX402Request = {
        url: "/api/rate",
        headers: { ...headers },
        query: {},
      };

      const reply: FastifyX402Reply = {
        header(name: string, value: string) {
          responseHeaders[name.toLowerCase()] = value;
          return undefined;
        },
        code(status: number) {
          return {
            send(body: unknown) {
              sent = { status, headers: responseHeaders, body: body as Record<string, unknown> };
              return undefined;
            },
          };
        },
      };

      let sent: ConformanceResponse | undefined;
      await preHandler(req, reply);

      if (sent) return sent;
      return {
        status: 200,
        headers: responseHeaders,
        body: { ok: true, txHash: req.x402Payment?.txHash },
      };
    },
  };
});

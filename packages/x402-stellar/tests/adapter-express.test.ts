import {
  x402Express,
  type ExpressX402Request,
  type ExpressX402Response,
} from "../src/adapters/express";
import {
  runAdapterConformance,
  type ConformanceConfig,
  type ConformanceResponse,
} from "./conformance";

runAdapterConformance("Express", (config: ConformanceConfig) => {
  const middleware = x402Express(config);

  function request(headers: Record<string, string>): Promise<ConformanceResponse> {
    return new Promise((resolve) => {
      const responseHeaders: Record<string, string> = {};

      const req: ExpressX402Request = {
        path: "/api/rate",
        headers: { ...headers },
        query: {},
      };

      const res: ExpressX402Response = {
        locals: {},
        setHeader(name: string, value: string) {
          responseHeaders[name.toLowerCase()] = value;
          return undefined;
        },
        status(code: number) {
          return {
            json(body: unknown) {
              resolve({
                status: code,
                headers: responseHeaders,
                body: body as Record<string, unknown>,
              });
              return undefined;
            },
          };
        },
      };

      middleware(req, res, () => {
        resolve({
          status: 200,
          headers: responseHeaders,
          body: {
            ok: true,
            txHash: (res.locals?.x402Payment as { txHash?: string } | undefined)?.txHash,
          },
        });
      });
    });
  }

  return { request };
});

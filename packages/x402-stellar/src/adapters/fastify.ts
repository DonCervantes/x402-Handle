// code/x402-stellar-middleware/src/adapters/fastify.ts
//
// Fastify adapter for the framework-agnostic x402 core (issue #206). Use it as
// a preHandler hook (globally, per-route, or via a plugin):
//
//   import { x402Fastify } from "@flovia/x402-stellar/fastify";
//   app.addHook("preHandler", x402Fastify({ destination, amountUsdc, network }));

import { createX402Core, type X402CoreOpts, type X402PaymentReceipt } from "../core";

/**
 * Structural subset of the Fastify request object the adapter relies on.
 * Real Fastify requests satisfy this shape; conformance tests provide a
 * literal object.
 */
export interface FastifyX402Request {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined> | URLSearchParams;
  /** Receipt attached by the adapter once a payment is consumed. */
  x402Payment?: X402PaymentReceipt;
}

/**
 * Structural subset of the Fastify reply object the adapter relies on.
 */
export interface FastifyX402Reply {
  header(name: string, value: string): unknown;
  code(status: number): { send(body: unknown): unknown };
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return value;
  }
  return undefined;
}

function readQueryMemo(query: FastifyX402Request["query"]): string | undefined {
  if (!query) return undefined;
  if (query instanceof URLSearchParams) return query.get("memo") ?? undefined;
  const memo = query.memo;
  return Array.isArray(memo) ? memo[0] : memo;
}

export function x402Fastify(opts: X402CoreOpts) {
  const handleX402 = createX402Core(opts);

  return async function x402FastifyPreHandler(
    req: FastifyX402Request,
    reply: FastifyX402Reply,
  ): Promise<void> {
    const outcome = await handleX402({
      path: req.url ?? "",
      paymentHeader: readHeader(req.headers, "x-payment"),
      memoQuery: readQueryMemo(req.query),
    });

    switch (outcome.kind) {
      case "passthrough":
        return;
      case "challenge":
      case "rejected":
      case "store-error": {
        for (const [name, value] of Object.entries(outcome.headers)) {
          reply.header(name, value);
        }
        reply.code(outcome.status).send(outcome.body);
        return;
      }
      case "paid": {
        // Adjuntar el recibo al request para que la ruta lo lea tras el hook;
        // el callback onPaymentVerified de la configuración cubre logging y
        // persistencia. Nada más que hacer — la ruta corre normalmente.
        req.x402Payment = outcome.receipt;
        return;
      }
    }
  };
}

/** Alias kept for symmetry with the other adapters' export names. */
export const x402FastifyPreHandler = x402Fastify;

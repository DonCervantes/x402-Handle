// code/x402-stellar-middleware/src/adapters/next.ts
//
// Next.js App Router adapter for the framework-agnostic x402 core (issue #206).
// Wrap any route handler exported from app/**/route.ts:
//
//   import { withX402 } from "@flovia/x402-stellar/next";
//   export const GET = withX402(handler, { destination, amountUsdc, network });

import { createX402Core, type X402CoreOpts, type X402PaymentReceipt } from "../core";

export type X402NextRouteHandler = (
  request: Request,
  context: unknown,
) => Response | Promise<Response>;

export type X402NextRouteContext = { x402Payment?: X402PaymentReceipt } & Record<string, unknown>;

export function withX402(handler: X402NextRouteHandler, opts: X402CoreOpts) {
  const handleX402 = createX402Core(opts);

  return async function x402NextRoute(request: Request, context: unknown): Promise<Response> {
    const url = new URL(request.url);
    const outcome = await handleX402({
      path: url.pathname,
      paymentHeader: request.headers.get("x-payment") ?? undefined,
      memoQuery: url.searchParams.get("memo") ?? undefined,
    });

    switch (outcome.kind) {
      case "passthrough":
        return handler(request, context);
      case "challenge":
      case "rejected":
      case "store-error": {
        const headers = new Headers({ "content-type": "application/json" });
        for (const [name, value] of Object.entries(outcome.headers)) {
          headers.set(name, value);
        }
        return new Response(JSON.stringify(outcome.body), {
          status: outcome.status,
          headers,
        });
      }
      case "paid": {
        const paidContext: X402NextRouteContext = {
          ...(context as Record<string, unknown>),
          x402Payment: outcome.receipt,
        };
        return handler(request, paidContext);
      }
    }
  };
}

/** Alias kept for symmetry with the other adapters' export names. */
export const x402Next = withX402;

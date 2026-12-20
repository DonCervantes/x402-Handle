// code/x402-stellar-middleware/src/server.ts
//
// Hono adapter for the framework-agnostic x402 core (core.ts).
//
// Uso:
//   import { x402Stellar } from "@flovia/x402-stellar/hono";
//   app.use("/api/*", x402Stellar({ destination, amountUsdc, network }));

import type { Context, MiddlewareHandler } from "hono";

import type { X402ServerConfig } from "./types";
import { verifyUsdcPayment } from "./verify";
import { createX402Core, type X402Outcome } from "./core";
import type { ReplayStore } from "./replay-store";

export interface X402StellarMiddlewareOpts extends X402ServerConfig {
  /**
   * Replay store used to atomically reserve consumed tx hashes. Production
   * deployments must pass the durable Postgres store; when omitted the
   * middleware falls back to the in-memory store, which refuses to start
   * under NODE_ENV=production.
   */
  replayStore?: ReplayStore;
  /** Verifier override, primarily for tests. */
  verifyPayment?: typeof verifyUsdcPayment;
}

export function x402Stellar(opts: X402StellarMiddlewareOpts): MiddlewareHandler {
  const handleX402 = createX402Core(opts);

  return async (c: Context, next) => {
    const outcome: X402Outcome = await handleX402({
      path: c.req.path,
      paymentHeader: c.req.header("X-PAYMENT"),
      memoQuery: c.req.query("memo"),
    });

    switch (outcome.kind) {
      case "passthrough":
        return next();
      case "challenge":
      case "rejected":
      case "store-error": {
        for (const [name, value] of Object.entries(outcome.headers)) {
          c.header(name, value);
        }
        return c.json(outcome.body, outcome.status);
      }
      case "paid": {
        // Adjuntar el recibo al contexto por si el handler quiere usarlo
        c.set("x402Payment" as any, outcome.receipt);
        return next();
      }
    }
  };
}

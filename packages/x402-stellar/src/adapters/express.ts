// code/x402-stellar-middleware/src/adapters/express.ts
//
// Express adapter for the framework-agnostic x402 core (issue #206).
//
// Uso:
//   import { x402Express } from "@flovia/x402-stellar/express";
//   app.use("/api/*", x402Express({ destination, amountUsdc, network }));

import { createX402Core, type X402CoreOpts } from "../core";

/**
 * Structural subset of the Express request object the adapter relies on.
 * Real Express requests satisfy this shape; conformance tests provide a
 * literal object.
 */
export interface ExpressX402Request {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined> | URLSearchParams;
}

/**
 * Structural subset of the Express response object the adapter relies on.
 */
export interface ExpressX402Response {
  setHeader(name: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown };
  locals?: Record<string, unknown>;
}

type NextFunction = (err?: unknown) => void;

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

function readQueryMemo(query: ExpressX402Request["query"]): string | undefined {
  if (!query) return undefined;
  if (query instanceof URLSearchParams) return query.get("memo") ?? undefined;
  const memo = query.memo;
  return Array.isArray(memo) ? memo[0] : memo;
}

export function x402Express(opts: X402CoreOpts) {
  const handleX402 = createX402Core(opts);

  return function x402ExpressMiddleware(
    req: ExpressX402Request,
    res: ExpressX402Response,
    next: NextFunction,
  ): void {
    void handleX402({
      path: req.path,
      paymentHeader: readHeader(req.headers, "x-payment"),
      memoQuery: readQueryMemo(req.query),
    }).then((outcome) => {
      switch (outcome.kind) {
        case "passthrough":
          next();
          return;
        case "challenge":
        case "rejected":
        case "store-error": {
          for (const [name, value] of Object.entries(outcome.headers)) {
            res.setHeader(name, value);
          }
          res.status(outcome.status).json(outcome.body);
          return;
        }
        case "paid": {
          if (res.locals) res.locals.x402Payment = outcome.receipt;
          next();
          return;
        }
      }
    });
  };
}

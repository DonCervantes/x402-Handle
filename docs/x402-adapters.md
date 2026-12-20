# x402-Stellar framework adapters

`@flovia/x402-stellar` charges for any HTTP endpoint in native Stellar USDC. The
protocol logic lives in a single framework-agnostic core, so joining the HANDLE
registry does not require adopting a particular server framework.

- Core: `createX402Core(opts) → handleX402({ path, paymentHeader, memoQuery })`
  returns one of:
  - `{ kind: "challenge", status: 402, headers, body }` — the payment challenge
  - `{ kind: "rejected", status: 402, headers, body }` — replay, memo mismatch,
    missing memo, and other verification failures
  - `{ kind: "store-error", status: 500 }` — replay store outage
  - `{ kind: "paid", receipt }` — consume the resource; the receipt carries
    `txHash`, `payer`, `amount`, `memo`
  - `{ kind: "passthrough" }` — request path outside the configured pattern
- Adapters only translate request/response shapes: `@flovia/x402-stellar/hono`,
  `/express`, `/fastify`, `/next`.
- Replay protection is the durable atomic store from issue #188: the hash is
  reserved before the Horizon verification call, released only on verification
  failure, and never expires. Production requires
  `X402_REPLAY_DATABASE_URL` (or a `postgres://` `DATABASE_URL`); the in-memory
  fallback refuses to run under `NODE_ENV=production`.

## Common configuration

Every adapter takes the same options object:

```ts
{
  destination: process.env.PROVIDER_PUBLIC!,   // Stellar account G...
  amountUsdc: process.env.PROVIDER_AMOUNT_USDC ?? "0.005",
  network: (process.env.STELLAR_NETWORK ?? "testnet") as "testnet" | "public",
  replayStore: await resolveReplayStore(process.env),
  onPaymentVerified: async ({ txHash, payer, amount }) => { /* optional */ },
}
```

## Hono

```ts
import { Hono } from "hono";
import { x402Stellar, resolveReplayStore } from "@flovia/x402-stellar/hono";

const app = new Hono();
app.use("/api/*", x402Stellar({
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: "0.005",
  network: "testnet",
  replayStore: await resolveReplayStore(process.env),
}));

app.get("/api/rate", (c) => {
  const paid = c.get("x402Payment" as any); // { txHash, payer, amount, memo }
  return c.json({ pair: "EUR/USD", rate: 1.0843 });
});
```

## Express

```ts
import express from "express";
import { x402Express, resolveReplayStore } from "@flovia/x402-stellar/express";

const app = express();
app.use("/api/*", x402Express({
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: "0.005",
  network: "testnet",
  replayStore: await resolveReplayStore(process.env),
}));

app.get("/api/rate", (req, res) => {
  const paid = res.locals.x402Payment; // { txHash, payer, amount, memo }
  res.json({ pair: "EUR/USD", rate: 1.0843 });
});
```

## Fastify

Use the adapter as a `preHandler` hook; after it resolves, the route runs and
the receipt is available on the request object.

```ts
import Fastify from "fastify";
import { x402Fastify, resolveReplayStore } from "@flovia/x402-stellar/fastify";

const app = Fastify();
app.addHook("preHandler", x402Fastify({
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: "0.005",
  network: "testnet",
  replayStore: await resolveReplayStore(process.env),
}));

app.get("/api/rate", async (request, reply) => {
  const paid = request.x402Payment; // { txHash, payer, amount, memo }
  return { pair: "EUR/USD", rate: 1.0843 };
});
```

## Next.js (App Router)

Wrap the exported route handler; the receipt is added to the handler context.

```ts
// app/api/rate/route.ts
import { withX402, resolveReplayStore } from "@flovia/x402-stellar/next";

const store = await resolveReplayStore(process.env);

export const GET = withX402(async (_request, context) => {
  const paid = context.x402Payment; // { txHash, payer, amount, memo }
  return Response.json({ pair: "EUR/USD", rate: 1.0843 });
}, {
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: "0.005",
  network: "testnet",
  replayStore: store,
});
```

## Provider onboarding: `handle init`

From `packages/x402-stellar` (and via the published `handle` CLI once the
package ships a bin entry):

```bash
bun run handle:init express   # hono | express | fastify | next
```

The command scaffolds the required `.env` keys (`PROVIDER_PUBLIC`,
`PROVIDER_AMOUNT_USDC`, `STELLAR_NETWORK`, `X402_REPLAY_DATABASE_URL`) without
overwriting existing values and prints the middleware snippet for the chosen
framework. Testnet registration against the Soroban registry contract requires
live RPC and is an explicit follow-up step, so this command — like
`bun run verify` — stays fully offline.

## Conformance suite

`tests/conformance.ts` runs the same suite against every adapter
(`tests/adapter-hono.test.ts`, `adapter-express.test.ts`,
`adapter-fastify.test.ts`, `adapter-next.test.ts`):

1. no `X-PAYMENT` header → `402` challenge with version, network, USDC asset,
   amount, destination, memo, and expiry, plus the `X-PAYMENT-MEMO` header;
2. valid payment → the protected resource is served once and the receipt
   (`txHash`) reaches the route handler;
3. replayed tx hash → `402 already_consumed` without a second verification;
4. expired challenge memo → `402 memo_mismatch`, and the released reservation
   lets the client retry the same hash successfully.

The suite runs as part of `bun run verify` for this package, which the root
`bun run verify` gate executes in CI.

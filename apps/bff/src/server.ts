import { createBffHandler } from "./http";
import { createX402DiscoveryStore } from "./data/x402-discovery/store";
import { resolveCorsConfig } from "./http/cors";
import { resolveRateLimitConfig } from "./http/rate-limit";

const port = Number(process.env.PORT ?? "3001");
const idleTimeout = Number(process.env.BFF_HTTP_IDLE_TIMEOUT_SECONDS ?? "60");

// Seed the x402 discovery store from committed slim snapshots at startup so the
// read endpoint serves data immediately (offline); the authorized refresh
// endpoint replaces it with live facilitator data on demand.
const x402Store = createX402DiscoveryStore();
const x402Status = x402Store.loadInitial();
console.log(
  `x402 discovery store: source=${x402Status.source} cdp=${x402Status.counts.cdp} dexter=${x402Status.counts.dexter} payai=${x402Status.counts.payai}`,
);

const corsConfig = resolveCorsConfig();
if (corsConfig.failClosed) {
  console.warn(
    "BFF_CORS_ALLOWED_ORIGINS is not set in production: every request with an Origin header gets 403.",
  );
}
console.log(
  `rate limits: trustedProxyHops=${resolveRateLimitConfig().trustedProxyHops} (0 means X-Forwarded-For is ignored)`,
);

const handler = createBffHandler(undefined, undefined, undefined, x402Store);

Bun.serve({
  port,
  idleTimeout,
  fetch: handler,
});

console.log(`Flovia BFF listening on http://localhost:${port}`);

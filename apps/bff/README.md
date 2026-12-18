# Flovia BFF

The BFF is a read-only demo API boundary for the frontend demo.

In Phase B, it provides read-only demo endpoints that return prepared read models.
The current BFF does not depend on `apps/cli` and returns responses in a canonical envelope that follows the Phase B contract in `packages/contracts`.

## Commands

```bash
bun install
cd apps/bff
bun run start
bun run verify
```

## Endpoints

- `GET /` -> `{ status: "ok", service: "flovia-bff" }`
- `GET /health` -> `{ status: "ok", service: "flovia-bff" }`
- `GET /customers` -> Phase B customer list projection
- `GET /customers/:address/profile` -> Phase B wallet profile projection
- `GET /customers/:address/intelligence` -> Phase B customer intelligence read model
- `GET /wallet-usage-graph` -> Phase B co-usage graph projection
- `GET /analytics/services/coingecko/summary` -> coingecko macro service analytics summary
- `GET /analytics/services/comparison` -> coingecko and public x402 peer service comparison
- `GET /analytics/services/quadrants` -> quadrant-ready service comparison data using average transactions per user vs endpoint diversity

The demo endpoint responses follow `docs/phase-b/api-contract.md` and the Phase B schema in `packages/contracts`.
Demo labels and expected future SDK telemetry fields are distinguished by `provenance` / `provenanceByField` / `reasons` in responses.

The following endpoints are not exposed in the initial Phase B implementation.

- `GET /demo-data`
- `GET /sdk-events`
- `GET /telemetry`
- `GET /patterns`
- `GET /summary`

## Data source

The current BFF returns deterministic fixtures / read models from `apps/bff/src/data/phase-b-demo.ts`.
Fixtures are validated by `packages/contracts` validators during module initialization.
Service analytics reuse the prepared coingecko transaction fixture, mock endpoint attribution fixture, and customer intelligence fixture.
Peer x402 service analytics are sparse fixture-context comparisons, not live global market totals; responses include provenance and sample-basis fields for explanation.

If future market intelligence endpoints are extended, it will also read generated snapshots, projections, or stored data.
The policy is not to issue live CDP / Bitquery / RPC / SDK collector calls per user request.

## Read-only policy

Demo endpoints accept GET only. Non-GET methods do not perform write operations and return an error response aligned with the read-only policy.

## HTTP security controls

The BFF enforces the following controls on mutating and LLM routes:

- **CORS allowlist**: set `BFF_CORS_ALLOWED_ORIGINS` to a comma-separated list of exact origins.
  POST routes and `/customers/:address/llm/*` routes reject unlisted origins with `403`.
  Preflight `OPTIONS` requests are answered for allowed origins.
- **Rate limits**: in-memory token buckets per client IP cover pay routes
  (`/stellar/playground/pay`, `/showcase/*/pay`), LLM routes, and `/aeo/x402/refresh`.
  Limits are configured with `BFF_RATE_LIMIT_PAY_PER_MINUTE`,
  `BFF_RATE_LIMIT_LLM_PER_MINUTE`, and `BFF_RATE_LIMIT_REFRESH_PER_MINUTE`.
  Exhausted buckets return `429` with a `retry-after` header.
- **LLM authentication**: LLM routes require `BFF_LLM_API_KEY`, supplied as `x-api-key`
  or `Authorization: Bearer <key>`. Missing or invalid keys return `401`.
- **LLM quota and caching**: daily call/token counters (`BFF_LLM_DAILY_CALL_LIMIT`,
  `BFF_LLM_DAILY_TOKEN_LIMIT`) return `429` when exhausted. Successful responses are cached
  per address for `BFF_LLM_RESPONSE_CACHE_TTL_MS`, and cache hits do not consume quota.

The rate limiter and daily quota state are in-memory, which is sufficient for a single BFF
instance. For multi-instance deployments, move the same token-bucket counters and daily
quota counters to Redis (atomic `INCR`/`EXPIRE` or Lua scripts keyed by route group, IP, and
UTC day) so all instances share limits and quotas.

Redis path:

1. Create a shared Redis client and store token buckets as
   `ratelimit:<group>:<ip>` hashes with token count and last-refill timestamp.
2. Use a Lua script to refill and consume tokens atomically, returning whether the request
   is allowed and the retry-after seconds.
3. Store daily quota counters as `llm:quota:<utc-day>:calls` and
   `llm:quota:<utc-day>:tokens` with a TTL of two days, incremented atomically before and
   after inference.
4. Keep the per-address response cache in Redis with a TTL matching
   `BFF_LLM_RESPONSE_CACHE_TTL_MS` when responses must be shared across instances.

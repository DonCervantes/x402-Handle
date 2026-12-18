# HANDLE

> Discovery, trust, and payment infrastructure for agentic APIs on Stellar.

HANDLE is the discovery and reputation layer for agent-to-agent payments on
Stellar. Agents discover providers from the on-chain Soroban registry, rank
them with a deterministic Trust Score, and pay per request in native USDC over
x402-Stellar.

**Naming decision:** the product is branded **HANDLE**. Existing `@flovia/*`
package names and other `flovia`/`fl-` identifiers are retained as internal
implementation identifiers; see the
[naming decision](docs/handle-naming-decision.md).

---

## Architecture

HANDLE follows a Stellar-native pipeline:

```text
Soroban registry (on-chain providers + payment logs)
        │
        ▼
Indexer (apps/cli/indexer.ts) ──► Postgres read model (apps/data)
        │
        ▼
BFF API (apps/bff)
        │
        ├──► Dashboard (apps/frontend)
        ▼
Agent SDK (@flovia/agent-sdk)
        │
        ▼
x402-Stellar (@flovia/x402-stellar) ──► paid provider endpoints
```

| Layer | Location | Responsibility |
| --- | --- | --- |
| **Registry** | `contracts/soroban-registry/` | Soroban contract that stores provider registrations and payment logs; source of truth for provider identity. |
| **Indexer** | `apps/cli/indexer.ts` | Polls Soroban registry events and mirrors providers/payments into Postgres (`indexer_state` cursor). |
| **Read model** | `apps/data/` | Postgres migrations and read-model tables consumed by the BFF. |
| **BFF** | `apps/bff/` | Bun HTTP API for Stellar providers, recommendations, stats, AEO discovery, and dashboard read models. |
| **Dashboard** | `apps/frontend/` | Next.js UI for provider discovery, Trust Score breakdowns, stats, and the agent playground. |
| **Agent SDK** | `packages/agent-sdk/` | `@flovia/agent-sdk` client exposing `discover()`, `recommend()`, `pay()`, and `discoverAndCall()`. |
| **x402-Stellar** | `packages/x402-stellar/` | Middleware and client for HTTP 402 challenges, native USDC payments on Stellar, Horizon verification, and replay protection. |
| **Demo provider** | `apps/demo-provider/` | Example Hono provider exposing a paid `/api/rate` endpoint through x402-Stellar. |

The `packages/sources`, `packages/intelligence`, and `packages/contracts`
workspaces contain shared Stellar/Horizon clients, deterministic Trust Score
and ranking logic, and Zod/TypeScript contracts.

---

## Quickstart on Testnet

Requirements:

- Bun `>=1.3.13`
- Node.js `>=20` for the frontend
- Optional: Rust + Stellar CLI for building/deploying the Soroban contract
- Optional: Docker + Postgres for the indexer read model

1. Install dependencies and create the local env file:

```sh
bun install
cp -n .env.example .env
```

2. Run the offline verification gate:

```sh
bun run verify
```

3. Start the BFF API (default `http://localhost:3001`):

```sh
bun --filter bff start
```

4. Start the dashboard (default `http://localhost:3000`) in another terminal:

```sh
bun --filter frontend dev
```

Or run the stack together with Docker Compose:

```sh
docker compose up --build
```

### Optional: Soroban registry on Testnet

Build and deploy the registry contract with the Stellar CLI, then store the
resulting contract ID in `.env` as `REGISTRY_CONTRACT_ID`:

```sh
cd contracts/soroban-registry
stellar contract build
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/flovia_registry.wasm \
  --source <ADMIN_SECRET_KEY> \
  --network testnet
stellar contract invoke \
  --id "$REGISTRY_CONTRACT_ID" \
  --source <ADMIN_SECRET_KEY> \
  --network testnet \
  -- initialize --admin <ADMIN_PUBLIC_KEY>
```

Never commit secret keys or `.env`. For the Postgres-backed read model and
indexer, configure `DATABASE_URL`, `REGISTRY_CONTRACT_ID`, and
`SOROBAN_RPC_URL`, then run:

```sh
bun --env-file=.env apps/cli/indexer.ts --watch
```

---

## Common commands

Run commands from the repository root unless noted.

```sh
bun run verify        # import boundaries, typecheck, tests, offline verification
bun run test          # workspace test suites
bun run typecheck     # strict TypeScript typecheck
bun run format        # format TypeScript / JSON with Biome
bun run format:check  # check formatting
```

Useful service commands:

```sh
bun --filter bff start            # BFF API on localhost:3001
bun --filter frontend dev         # dashboard on localhost:3000
bun --filter demo-provider start  # example x402-Stellar provider
```

---

## Security status

- **Testnet only.** HANDLE is currently a Stellar Testnet project. Stellar
  Public (mainnet) deployment is **NO-GO** until the
  [Stellar Public mainnet go-live checklist](docs/stellar-mainnet-go-live-checklist.md)
  is green or every exception has a signed waiver in issue #41.
- **Registry prerequisites.** The current v1 contract allows any caller to
  invoke `log_payment`, and pause/admin recovery is not complete. These
  prerequisite gates are tracked in the go-live checklist and must be resolved
  or explicitly waived before any Public deployment.
- **Sponsored fees.** Fee sponsorship is Testnet-only and opt-in; Public
  sponsorship is disabled until challenge binding and the operational review
  are complete. See [sponsored fees](docs/stellar-sponsored-fees.md).
- **Secrets.** No secret keys, seed phrases, or unredacted credentials belong
  in the repository or docs. Use `.env.example` as a template and keep `.env`
  local.
- **Contract details.** See the
  [Soroban registry README](contracts/soroban-registry/README.md) for the
  current contract scope and security notes.

Release gating and deployment evidence live in the
[Stellar Public mainnet go-live checklist](docs/stellar-mainnet-go-live-checklist.md)
and issue #41.

---

## Naming and internal identifiers

HANDLE keeps these existing identifiers as internal compatibility names:

- root workspace package `flovia-poc`
- packages `@flovia/agent-sdk` and `@flovia/x402-stellar`
- BFF service identifier `flovia-bff`
- payment memo prefix `fl-`
- Soroban crate/package `flovia-registry`

See the [naming decision](docs/handle-naming-decision.md) for the full
rationale and scope.

# HANDLE naming decision

- **Status:** Accepted
- **Date:** 2026-12-18
- **Issue:** [#200](https://github.com/DonCervantes/x402-Handle/issues/200) (re-files #86/#164)

## Decision

The product-facing name is **HANDLE**.

Existing `flovia` / `@flovia` identifiers are retained as **internal
implementation identifiers** rather than renamed in this change:

| Identifier | Current value | Scope |
| --- | --- | --- |
| Root workspace package | `flovia-poc` | Internal monorepo package name |
| Agent SDK package | `@flovia/agent-sdk` | Workspace package identifier |
| x402-Stellar package | `@flovia/x402-stellar` | Workspace package identifier |
| BFF service identifier | `flovia-bff` | JSON `service` field returned by the BFF |
| Payment memo prefix | `fl-` | On-chain x402 payment memo prefix |
| Soroban crate/package | `flovia-registry` | Contract crate and built WASM name |
| SDK client class | `Flovia` | Exported TypeScript class in `@flovia/agent-sdk` |

User-facing documentation and branding use **HANDLE**. New code and docs must
use HANDLE for product naming and must not introduce new `flovia` identifiers
except where required for compatibility with the identifiers above.

## Rationale

- Renaming workspace packages (`@flovia/*`), service identifiers, memo prefixes,
  and the contract crate would be a graph-wide breaking change for imports,
  deployed read models, payment memos, and existing consumers.
- Keeping the identifiers stable preserves compatibility while allowing the
  product, README, dashboard, and docs to present a single coherent HANDLE
  brand.
- The go-live checklist already refers to the Soroban registry as HANDLE, so
  documenting the internal identifier mapping removes the ambiguity without a
  risky rename.

## Applied scope

- The root `README.md` presents HANDLE as the product, documents the
  architecture and Testnet quickstart, and links this decision.
- Existing frontend product surfaces and deployment metadata use HANDLE
  branding.
- `flovia` identifiers remain documented here as internal legacy names; a
  future coordinated rename can be done only with migration/aliasing for
  packages, service consumers, and on-chain memo handling.

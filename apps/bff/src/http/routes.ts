export const readonlyRoutes = new Set([
  "/",
  "/health",
  "/ready",
  "/providers",
  "/customers",
  "/wallet-usage-graph",
  "/aeo/x402",
  "/analytics/services/coingecko/summary",
  "/analytics/services/comparison",
  "/analytics/services/quadrants",
  "/analytics/routes/summary",
  "/analytics/routes/sankey",
  // Día 4 — registry Stellar (separado del data layer legacy de arriba)
  "/stellar/health",
  "/stellar/providers",
  "/stellar/recommend",
  "/stats/overview",
]);

// POST-only — ejecuta el pago x402 real (server-side, ver data/stellar-playground.ts).
export const STELLAR_PLAYGROUND_PAY_PATH = "/stellar/playground/pay";

// `/stellar/providers/:id` y `/stellar/providers/:id/intelligence` —
// el id es "<contractId>/<providerId>", por eso matcheamos hasta el final
// del path y separamos el sufijo "/intelligence" explícitamente.
const STELLAR_PROVIDER_INTELLIGENCE_PATTERN = /^\/stellar\/providers\/(.+)\/intelligence$/;
const STELLAR_PROVIDER_DETAIL_PATTERN = /^\/stellar\/providers\/(.+)$/;

export type StellarProviderRouteMatch =
  | { kind: "detail"; id: string }
  | { kind: "intelligence"; id: string };

export const matchStellarProviderRoute = (path: string): StellarProviderRouteMatch | null => {
  const intelligenceMatch = path.match(STELLAR_PROVIDER_INTELLIGENCE_PATTERN);
  if (intelligenceMatch?.[1]) {
    return { kind: "intelligence", id: decodeURIComponent(intelligenceMatch[1]) };
  }
  const detailMatch = path.match(STELLAR_PROVIDER_DETAIL_PATTERN);
  if (detailMatch?.[1]) {
    return { kind: "detail", id: decodeURIComponent(detailMatch[1]) };
  }
  return null;
};

// Authorized POST endpoint that triggers a live x402 discovery refresh.
export const AEO_X402_REFRESH_PATH = "/aeo/x402/refresh";

// POST-only showcase routes that pay from a server-side wallet.
export const SHOWCASE_PAY_PATHS: ReadonlySet<string> = new Set([
  "/showcase/stripe-mpp/pay",
  "/showcase/solana-mpp/pay",
]);

// GET showcase paid APIs. Without a credential they open a real payment with
// the provider (Stripe PaymentIntent, HitPay checkout, Solana challenge).
export const SHOWCASE_PAID_PATHS: ReadonlySet<string> = new Set([
  "/showcase/stripe-mpp/paid",
  "/showcase/hitpay-mpp/paid",
  "/showcase/solana-mpp/paid",
]);

export type CustomerRouteKind =
  | "profile"
  | "intelligence"
  | "upsellMetrics"
  | "upsellExplanation"
  | "workflowIntent";

export type CustomerRouteMatch = {
  kind: CustomerRouteKind;
  address: string;
};

const customerRoutePatterns: Array<[CustomerRouteKind, RegExp]> = [
  ["profile", /^\/customers\/([^/]+)\/profile$/],
  ["intelligence", /^\/customers\/([^/]+)\/intelligence$/],
  ["upsellMetrics", /^\/customers\/([^/]+)\/llm\/upsell-metrics$/],
  ["upsellExplanation", /^\/customers\/([^/]+)\/llm\/upsell-explanation$/],
  ["workflowIntent", /^\/customers\/([^/]+)\/llm\/workflow-intent$/],
];

// Customer routes that run model inference on every call.
export const LLM_GENERATION_ROUTE_KINDS: ReadonlySet<CustomerRouteKind> = new Set([
  "upsellExplanation",
  "workflowIntent",
]);

export const normalizePath = (url: URL) => url.pathname.replace(/\/$/, "") || "/";

export const matchCustomerRoute = (path: string): CustomerRouteMatch | null => {
  for (const [kind, pattern] of customerRoutePatterns) {
    const match = path.match(pattern);
    if (match?.[1]) return { kind, address: match[1] };
  }
  return null;
};

// `/providers/:providerId` — single-provider detail (full row, incl. `resources`).
// The list endpoint (`/providers`) is intentionally lightweight, so callers that
// need a specific provider's full payload fetch it here by canonical providerId.
const PROVIDER_DETAIL_PATTERN = /^\/providers\/([^/]+)$/;

export const matchProviderDetailRoute = (path: string): { providerId: string } | null => {
  const match = path.match(PROVIDER_DETAIL_PATTERN);
  if (!match?.[1]) return null;
  return { providerId: decodeURIComponent(match[1]) };
};

export type RateLimitedRoute = "pay" | "llm" | "refresh";

/**
 * Which rate limit bucket a request falls into, or `null` for unlimited routes.
 * Showcase `/paid` shares the `pay` bucket with the pay routes because an
 * unauthenticated GET there still creates a payment with the provider.
 */
export const matchRateLimitedRoute = (
  method: string,
  path: string,
  customerRoute: CustomerRouteMatch | null,
): RateLimitedRoute | null => {
  if (method === "POST" && (path === STELLAR_PLAYGROUND_PAY_PATH || SHOWCASE_PAY_PATHS.has(path))) {
    return "pay";
  }
  if (method === "GET" && SHOWCASE_PAID_PATHS.has(path)) return "pay";
  if (method === "GET" && customerRoute && LLM_GENERATION_ROUTE_KINDS.has(customerRoute.kind)) {
    return "llm";
  }
  if (method === "POST" && path === AEO_X402_REFRESH_PATH) return "refresh";
  return null;
};

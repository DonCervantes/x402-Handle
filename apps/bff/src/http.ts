import { timingSafeEqual } from "node:crypto";
import { normalizePaymentRecipientAddress } from "contracts";
import {
  type BffAnalyticsDataSource,
  fixtureAnalyticsDataSource,
  resolveAnalyticsDataSource,
} from "./data/analytics-source";
import { BffLlmUnavailableError, type BffLlmService, resolveBffLlmService } from "./data/llm";
import { type ProviderListView, deriveProviderListView } from "./data/provider-list-view";
import { buildWorkflowIntentInputFromProfile, toWorkflowIntentInput } from "./data/workflow-intent";
import { type X402DiscoveryStore, createX402DiscoveryStore } from "./data/x402-discovery/store";
import {
  json,
  analyticsLoading,
  analyticsUnavailable,
  badRequest,
  cachedJson,
  forbidden,
  llmFailed,
  llmQuotaExceeded,
  llmUnavailable,
  methodNotAllowed,
  notFound,
  originNotAllowed,
  rateLimited,
  unauthorized,
  workflowIntentFailed,
  workflowIntentNoCandidateSessions,
  workflowIntentReady,
  workflowIntentUnavailable,
} from "./http/responses";
import {
  LlmDailyQuota,
  TtlCache,
  createPerMinuteRateLimiter,
  estimateLlmTokens,
  extractApiKey,
  extractClientIp,
  parseAllowedOrigins,
  parseNonNegativeInteger,
  timingSafeStringEqual,
} from "./http/security";
import {
  AEO_X402_REFRESH_PATH,
  STELLAR_PLAYGROUND_PAY_PATH,
  matchCustomerRoute,
  matchProviderDetailRoute,
  matchStellarProviderRoute,
  normalizePath,
  readonlyRoutes,
} from "./http/routes";
import { handleShowcaseRoute, showcaseRoutes } from "./showcase";
import { getStellarHealth } from "./data/stellar-health";
import { runPlaygroundPayment } from "./data/stellar-playground";
import {
  getProviderIntelligence,
  getStatsOverview,
  getStellarProviderById,
  listStellarProviders,
  recommendStellarProviders,
} from "./data/stellar-providers";

type RequestTimeoutController = {
  timeout(request: Request, seconds: number): void;
};
type RuntimeEnv = NodeJS.ProcessEnv;
export type BffRuntimeMetadata = {
  commitHash: string | null;
  startedAt: string;
};

const isPromiseLike = <T>(value: T | Promise<T>): value is Promise<T> =>
  typeof (value as Promise<T>).then === "function";

type AnalyticsLoadState =
  | {
      status: "loading";
      promise: Promise<BffAnalyticsDataSource>;
      dataSource?: undefined;
      error?: undefined;
    }
  | {
      status: "ready" | "fallback";
      promise: Promise<BffAnalyticsDataSource>;
      dataSource: BffAnalyticsDataSource & ProviderListView;
      error?: string;
    }
  | {
      status: "failed";
      promise: Promise<BffAnalyticsDataSource>;
      dataSource?: undefined;
      error: string;
    };

const PAY_ROUTES = new Set([
  STELLAR_PLAYGROUND_PAY_PATH,
  "/showcase/stripe-mpp/pay",
  "/showcase/solana-mpp/pay",
]);

const DEFAULT_RATE_LIMIT_PAY_PER_MINUTE = 30;
const DEFAULT_RATE_LIMIT_LLM_PER_MINUTE = 20;
const DEFAULT_RATE_LIMIT_REFRESH_PER_MINUTE = 10;
const DEFAULT_LLM_DAILY_CALL_LIMIT = 100;
const DEFAULT_LLM_DAILY_TOKEN_LIMIT = 200_000;
const DEFAULT_LLM_RESPONSE_CACHE_TTL_MS = 300_000;

type UpsellExplanationResult = Awaited<
  ReturnType<BffLlmService["generateUpsellExplanation"]>
>;
type WorkflowIntentResult = Awaited<
  ReturnType<BffLlmService["generateWorkflowIntentExplanation"]>
>;

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;

const normalizeCommitHash = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  if (!trimmed || !COMMIT_HASH_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
};

const resolveCommitHash = (env: RuntimeEnv) =>
  normalizeCommitHash(env.BFF_COMMIT_HASH) ??
  normalizeCommitHash(env.DEPLOY_GIT_SHA) ??
  normalizeCommitHash(env.GITHUB_SHA) ??
  normalizeCommitHash(env.BFF_DEPLOY_ID) ??
  "unknown";

const bytesToMib = (bytes: number) => Math.round(bytes / 1024 / 1024);

const memoryUsageMib = () => {
  const memory = process.memoryUsage();
  return {
    rss: bytesToMib(memory.rss),
    heapTotal: bytesToMib(memory.heapTotal),
    heapUsed: bytesToMib(memory.heapUsed),
    external: bytesToMib(memory.external),
    arrayBuffers: bytesToMib(memory.arrayBuffers),
  };
};

export const resolveBffRuntimeMetadata = (
  env: RuntimeEnv = process.env,
  now: Date = new Date(),
): BffRuntimeMetadata => ({
  commitHash: resolveCommitHash(env),
  startedAt: now.toISOString(),
});

export const createBffHandler = (
  dataSource: BffAnalyticsDataSource | Promise<BffAnalyticsDataSource> | undefined = undefined,
  llmService: BffLlmService | null = resolveBffLlmService(),
  runtimeMetadata: BffRuntimeMetadata = resolveBffRuntimeMetadata(),
  x402Store: X402DiscoveryStore = createX402DiscoveryStore(),
) => {
  let analyticsState: AnalyticsLoadState;

  // Attach request-cheap derived views (lightweight provider list + by-id lookup)
  // once, at the moment a data source becomes ready, so request handlers never
  // pay to strip/index the catalog per request.
  const withProviderViews = (
    source: BffAnalyticsDataSource,
  ): BffAnalyticsDataSource & ProviderListView => ({
    ...source,
    ...deriveProviderListView(source.providers),
  });

  const setFallbackState = (promise: Promise<BffAnalyticsDataSource>, error: unknown) => {
    const message = error instanceof Error ? error.message : "Analytics preload failed.";
    console.error("Analytics preload failed; falling back to fixture analytics.", error);
    analyticsState = {
      status: "fallback",
      promise,
      dataSource: withProviderViews(fixtureAnalyticsDataSource),
      error: message,
    };
    return fixtureAnalyticsDataSource;
  };

  const preloadAnalytics = (): Promise<BffAnalyticsDataSource> => {
    try {
      const resolved = dataSource ?? resolveAnalyticsDataSource();
      if (!isPromiseLike(resolved)) {
        const promise = Promise.resolve(resolved);
        analyticsState = {
          status: "ready",
          promise,
          dataSource: withProviderViews(resolved),
        };
        return promise;
      }

      const sourcePromise = resolved;
      const promise = sourcePromise.then(
        (loaded) => {
          analyticsState = {
            status: "ready",
            promise: sourcePromise,
            dataSource: withProviderViews(loaded),
          };
          return loaded;
        },
        (error) => setFallbackState(Promise.resolve(fixtureAnalyticsDataSource), error),
      );
      analyticsState = {
        status: "loading",
        promise,
      };
      return promise;
    } catch (error) {
      const promise = Promise.resolve(fixtureAnalyticsDataSource);
      setFallbackState(promise, error);
      return promise;
    }
  };

  void preloadAnalytics();

  const allowedOrigins = parseAllowedOrigins(process.env.BFF_CORS_ALLOWED_ORIGINS);
  const payRateLimiter = createPerMinuteRateLimiter(
    parseNonNegativeInteger(
      process.env.BFF_RATE_LIMIT_PAY_PER_MINUTE,
      DEFAULT_RATE_LIMIT_PAY_PER_MINUTE,
    ),
  );
  const llmRateLimiter = createPerMinuteRateLimiter(
    parseNonNegativeInteger(
      process.env.BFF_RATE_LIMIT_LLM_PER_MINUTE,
      DEFAULT_RATE_LIMIT_LLM_PER_MINUTE,
    ),
  );
  const refreshRateLimiter = createPerMinuteRateLimiter(
    parseNonNegativeInteger(
      process.env.BFF_RATE_LIMIT_REFRESH_PER_MINUTE,
      DEFAULT_RATE_LIMIT_REFRESH_PER_MINUTE,
    ),
  );
  const llmApiKey = process.env.BFF_LLM_API_KEY?.trim() ?? "";
  const llmDailyQuota = new LlmDailyQuota({
    maxCalls: parseNonNegativeInteger(
      process.env.BFF_LLM_DAILY_CALL_LIMIT,
      DEFAULT_LLM_DAILY_CALL_LIMIT,
    ),
    maxTokens: parseNonNegativeInteger(
      process.env.BFF_LLM_DAILY_TOKEN_LIMIT,
      DEFAULT_LLM_DAILY_TOKEN_LIMIT,
    ),
  });
  const llmResponseCacheTtlMs = parseNonNegativeInteger(
    process.env.BFF_LLM_RESPONSE_CACHE_TTL_MS,
    DEFAULT_LLM_RESPONSE_CACHE_TTL_MS,
  );
  const llmUpsellCache = new TtlCache<UpsellExplanationResult>();
  const llmWorkflowCache = new TtlCache<WorkflowIntentResult>();

  const withCors = (response: Response, headers: Record<string, string>): Response => {
    if (Object.keys(headers).length === 0) return response;
    const merged = new Headers(response.headers);
    for (const [key, value] of Object.entries(headers)) {
      merged.set(key, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: merged,
    });
  };

  const getReadyDataSource = () => {
    if (analyticsState.status === "ready" || analyticsState.status === "fallback") {
      return analyticsState.dataSource;
    }
    return null;
  };

  const analyticsStatusBody = () => {
    const body: Record<string, string | null> = {
      analyticsStatus: analyticsState.status,
    };
    return body;
  };

  const extractRefreshToken = (request: Request): string | null => {
    const auth = request.headers.get("authorization");
    if (auth?.toLowerCase().startsWith("bearer ")) {
      const token = auth.slice(7).trim();
      if (token) return token;
    }
    const headerToken = request.headers.get("x-refresh-token")?.trim();
    return headerToken && headerToken.length > 0 ? headerToken : null;
  };

  const tokensMatch = (provided: string, expected: string): boolean => {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const handleAeoRefresh = async (
    request: Request,
    server?: RequestTimeoutController,
  ): Promise<Response> => {
    const expected = process.env.BFF_X402_REFRESH_TOKEN?.trim();
    if (!expected) {
      return forbidden(
        "x402 discovery refresh is disabled (set BFF_X402_REFRESH_TOKEN to enable).",
      );
    }
    const provided = extractRefreshToken(request);
    if (!provided || !tokensMatch(provided, expected)) {
      return unauthorized("Invalid x402 discovery refresh token.");
    }
    try {
      // A full live refresh paginates thousands of resources; disable the idle timeout.
      server?.timeout(request, 0);
      const status = await x402Store.refresh();
      return json({ status: "ok", ...status });
    } catch (error) {
      return json(
        {
          error: "x402_refresh_failed",
          message: error instanceof Error ? error.message : String(error),
        },
        { status: 502 },
      );
    }
  };

  const routeRequest = async (request: Request, server?: RequestTimeoutController) => {
    const url = new URL(request.url);
    const path = normalizePath(url);
    const customerRoute = matchCustomerRoute(path);
    const providerRoute = matchProviderDetailRoute(path);
    const stellarProviderRoute = matchStellarProviderRoute(path);

    // ─── Día 4 — registry Stellar (independiente del data layer legacy) ───
    if (request.method === "GET" && path === "/stellar/health") {
      return json(await getStellarHealth());
    }
    if (request.method === "GET" && path === "/stellar/providers") {
      return cachedJson(await listStellarProviders());
    }
    if (request.method === "GET" && stellarProviderRoute) {
      if (stellarProviderRoute.kind === "detail") {
        const provider = await getStellarProviderById(stellarProviderRoute.id);
        return provider ? cachedJson(provider) : notFound(path);
      }
      const intelligence = await getProviderIntelligence(stellarProviderRoute.id);
      return intelligence ? cachedJson(intelligence) : notFound(path);
    }
    if (request.method === "GET" && path === "/stellar/recommend") {
      const category = url.searchParams.get("category") ?? undefined;
      const maxPriceUsdcRaw = url.searchParams.get("maxPriceUsdc");
      const maxPriceUsdc = maxPriceUsdcRaw ? Number(maxPriceUsdcRaw) : undefined;
      return json(await recommendStellarProviders({ category, maxPriceUsdc }));
    }
    if (request.method === "GET" && path === "/stats/overview") {
      return cachedJson(await getStatsOverview());
    }
    if (request.method === "POST" && path === STELLAR_PLAYGROUND_PAY_PATH) {
      const body = await request.json().catch(() => null);
      const providerId = typeof body?.providerId === "string" ? body.providerId : null;
      if (!providerId) return badRequest("Body debe incluir { providerId: string }.");
      // El pago real toma varios segundos (submit + confirmación en Horizon).
      server?.timeout(request, 0);
      const result = await runPlaygroundPayment(providerId);
      return json(result, { status: result.ok ? 200 : 422 });
    }

    if (request.method !== "GET") {
      if (request.method === "POST" && path === AEO_X402_REFRESH_PATH) {
        return handleAeoRefresh(request, server);
      }

      if (
        request.method === "POST" &&
        (path === "/showcase/stripe-mpp/pay" || path === "/showcase/solana-mpp/pay")
      ) {
        return handleShowcaseRoute(request, path) ?? notFound(path);
      }

      if (
        readonlyRoutes.has(path) ||
        showcaseRoutes.has(path) ||
        customerRoute !== null ||
        providerRoute !== null
      ) {
        return methodNotAllowed();
      }

      return notFound(path);
    }

    switch (path) {
      case "/":
        return json({ service: "flovia-bff", status: "ok" });
      case "/health":
        return json({
          status: "ok",
          service: "flovia-bff",
          commitHash: runtimeMetadata.commitHash,
          startedAt: runtimeMetadata.startedAt,
          memory: memoryUsageMib(),
          ...analyticsStatusBody(),
        });
      case "/ready":
        if (analyticsState.status === "loading") {
          return json(
            {
              status: "loading",
              service: "flovia-bff",
              ...analyticsStatusBody(),
            },
            { status: 503 },
          );
        }
        if (analyticsState.status === "failed") {
          return json(
            {
              status: "unavailable",
              service: "flovia-bff",
              ...analyticsStatusBody(),
            },
            { status: 503 },
          );
        }
        return json({
          status: "ok",
          service: "flovia-bff",
          ...analyticsStatusBody(),
        });
      case "/aeo/x402": {
        // Independent of the analytics read model — served from the discovery store.
        // `service` may be a comma-separated list of candidate hosts; the first
        // host with discovery data wins (providers may not publish a serviceUrl,
        // so the frontend also passes observed/MPP endpoint hosts).
        const hosts = (url.searchParams.get("service") ?? "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        if (hosts.length === 0) return badRequest("Query parameter 'service' is required.");
        for (const host of hosts) {
          const aggregate = x402Store.getAggregate(host);
          if (aggregate) return cachedJson(aggregate);
        }
        return notFound(path);
      }
      default:
        break;
    }

    const showcaseResponse = handleShowcaseRoute(request, path);
    if (showcaseResponse) return showcaseResponse;

    if (!readonlyRoutes.has(path) && customerRoute === null && providerRoute === null) {
      return notFound(path);
    }

    const activeDataSource = getReadyDataSource();
    if (!activeDataSource) {
      return analyticsState.status === "loading"
        ? analyticsLoading()
        : analyticsUnavailable(analyticsState.error);
    }

    switch (path) {
      case "/providers":
        return cachedJson(activeDataSource.providersList);
      case "/customers": {
        const serviceId = url.searchParams.get("serviceId");
        if (serviceId) {
          return cachedJson(activeDataSource.getCustomersByServiceId(serviceId));
        }
        return cachedJson(
          activeDataSource.getCustomers(url.searchParams.get("payTo") ?? undefined),
        );
      }
      case "/wallet-usage-graph":
        return cachedJson(activeDataSource.walletUsageGraph);
      case "/analytics/services/coingecko/summary":
        return cachedJson(activeDataSource.serviceSummary);
      case "/analytics/services/comparison":
        return cachedJson(activeDataSource.serviceComparison);
      case "/analytics/services/quadrants":
        return cachedJson(activeDataSource.serviceQuadrants);
      case "/analytics/routes/summary":
        return cachedJson(activeDataSource.routeSummary);
      case "/analytics/routes/sankey":
        return cachedJson(activeDataSource.routeSankey);
      default:
        break;
    }

    if (providerRoute) {
      const provider = activeDataSource.getProviderById(providerRoute.providerId);
      return provider ? cachedJson(provider) : notFound(path);
    }

    if (customerRoute?.kind === "profile") {
      const normalizedAddress = normalizePaymentRecipientAddress(customerRoute.address);
      const profile = activeDataSource.getCustomerProfile(normalizedAddress);

      if (!profile) {
        return notFound(path);
      }

      return cachedJson(profile);
    }

    if (customerRoute?.kind === "intelligence") {
      const normalizedAddress = normalizePaymentRecipientAddress(customerRoute.address);
      const intelligence = activeDataSource.getCustomerIntelligence(normalizedAddress);

      if (!intelligence) {
        return notFound(path);
      }

      return cachedJson(intelligence);
    }

    if (customerRoute?.kind === "upsellMetrics") {
      const normalizedAddress = normalizePaymentRecipientAddress(customerRoute.address);
      const metrics = activeDataSource.getCustomerUpsellMetrics(normalizedAddress);

      if (!metrics) {
        return notFound(path);
      }

      return cachedJson(metrics);
    }

    if (customerRoute?.kind === "upsellExplanation") {
      const normalizedAddress = normalizePaymentRecipientAddress(customerRoute.address);
      const metrics = activeDataSource.getCustomerUpsellMetrics(normalizedAddress);

      if (!metrics) {
        return notFound(path);
      }

      const cacheKey = `upsell:${normalizedAddress}`;
      const cached = llmUpsellCache.get(cacheKey);
      if (cached) {
        return json(cached);
      }

      if (!llmService) {
        return llmUnavailable();
      }

      if (!llmDailyQuota.canStartCall()) {
        return llmQuotaExceeded();
      }

      try {
        // QVAC may need to download and load a local model on the first request.
        server?.timeout(request, 0);
        llmDailyQuota.recordCall();
        const result = await llmService.generateUpsellExplanation(metrics);
        llmDailyQuota.recordTokens(estimateLlmTokens(result));
        llmUpsellCache.set(cacheKey, result, llmResponseCacheTtlMs);
        return json(result);
      } catch (error) {
        if (error instanceof BffLlmUnavailableError) {
          return llmUnavailable();
        }
        console.error("LLM upsell explanation request failed.", error);
        return llmFailed(error);
      }
    }

    if (customerRoute?.kind === "workflowIntent") {
      const normalizedAddress = normalizePaymentRecipientAddress(customerRoute.address);
      const profile = activeDataSource.getCustomerProfile(normalizedAddress);

      if (!profile) {
        return notFound(path);
      }

      const selection = buildWorkflowIntentInputFromProfile(profile);
      const input = toWorkflowIntentInput(selection);

      if (!input) {
        return workflowIntentNoCandidateSessions({
          address: normalizedAddress,
          profile,
          selection,
          input,
        });
      }

      const unavailableResponse = () =>
        workflowIntentUnavailable({ address: normalizedAddress, profile, selection, input });

      const cacheKey = `workflow:${normalizedAddress}`;
      const cached = llmWorkflowCache.get(cacheKey);
      if (cached) {
        return workflowIntentReady({
          address: normalizedAddress,
          profile,
          selection,
          input,
          result: cached,
        });
      }

      if (!llmService) {
        return unavailableResponse();
      }

      if (!llmDailyQuota.canStartCall()) {
        return llmQuotaExceeded();
      }

      try {
        server?.timeout(request, 0);
        llmDailyQuota.recordCall();
        const result = await llmService.generateWorkflowIntentExplanation({
          address: normalizedAddress,
          sourceGeneratedAt: profile.generatedAt,
          input,
        });
        llmDailyQuota.recordTokens(estimateLlmTokens(result));
        llmWorkflowCache.set(cacheKey, result, llmResponseCacheTtlMs);

        return workflowIntentReady({
          address: normalizedAddress,
          profile,
          selection,
          input,
          result,
        });
      } catch (error) {
        if (error instanceof BffLlmUnavailableError) {
          return unavailableResponse();
        }
        console.error("Workflow intent request failed.", error);
        return workflowIntentFailed({
          address: normalizedAddress,
          profile,
          selection,
          input,
          error,
        });
      }
    }

    return notFound(path);
  };

  return async (request: Request, server?: RequestTimeoutController): Promise<Response> => {
    const path = normalizePath(new URL(request.url));
    const customerRoute = matchCustomerRoute(path);
    const llmRoute = customerRoute !== null && path.includes("/llm/");
    const corsProtected =
      request.method === "POST" || request.method === "OPTIONS" || llmRoute;
    const origin = request.headers.get("origin");
    const corsHeaders: Record<string, string> = {};

    if (corsProtected && origin) {
      if (!allowedOrigins.has(origin)) {
        return originNotAllowed();
      }
      corsHeaders["access-control-allow-origin"] = origin;
      corsHeaders.vary = "Origin";
    }

    if (request.method === "OPTIONS" && corsProtected) {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers":
            request.headers.get("access-control-request-headers") ??
            "Content-Type, Authorization, X-API-Key",
          "access-control-max-age": "600",
        },
      });
    }

    const clientIp = extractClientIp(request);
    const rateLimiter =
      request.method === "POST" && PAY_ROUTES.has(path)
        ? payRateLimiter
        : llmRoute
          ? llmRateLimiter
          : request.method === "POST" && path === AEO_X402_REFRESH_PATH
            ? refreshRateLimiter
            : null;

    if (rateLimiter) {
      const decision = rateLimiter.consume(clientIp);
      if (!decision.allowed) {
        return withCors(rateLimited(decision.retryAfterSeconds), corsHeaders);
      }
    }

    if (llmRoute && request.method === "GET") {
      const provided = extractApiKey(request);
      if (!llmApiKey || !provided || !timingSafeStringEqual(provided, llmApiKey)) {
        return withCors(unauthorized("Missing or invalid LLM API key."), corsHeaders);
      }
    }

    const response = await routeRequest(request, server);
    return withCors(response, corsHeaders);
  };
};

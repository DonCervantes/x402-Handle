import { rateLimited } from "./responses";

type RuntimeEnv = NodeJS.ProcessEnv;

/**
 * - `pay`: anything that can move money or open a payment with a provider
 *   (Stellar playground pay, showcase /pay, and showcase /paid, which creates a
 *   Stripe PaymentIntent or HitPay checkout for an unauthenticated caller).
 * - `llm`: routes that run model inference.
 * - `refresh`: the token-gated x402 discovery refresh.
 */
export type RateLimitBucket = "pay" | "llm" | "refresh";

export type RateLimitRule = { max: number; windowMs: number };

export type RateLimitConfig = {
  rules: Record<RateLimitBucket, RateLimitRule>;
  /**
   * Number of reverse proxies in front of the BFF that append to
   * X-Forwarded-For. 0 (default) ignores the header and uses the socket address.
   */
  trustedProxyHops: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
};

export type ClientAddressSource = {
  requestIP?: (request: Request) => { address: string } | null;
};

export type RateLimiter = {
  /** Returns a 429 response when the caller is over the bucket limit, otherwise `null`. */
  consume: (
    bucket: RateLimitBucket,
    request: Request,
    server?: ClientAddressSource,
  ) => Response | null;
};

export const DEFAULT_RATE_LIMIT_RULES: Record<RateLimitBucket, RateLimitRule> = {
  pay: { max: 10, windowMs: 10 * 60_000 },
  llm: { max: 20, windowMs: 60_000 },
  refresh: { max: 6, windowMs: 60 * 60_000 },
};

// Stop tracking idle callers once the table gets large, so a spray of
// addresses cannot grow memory without bound.
const SWEEP_THRESHOLD = 10_000;

const positiveInteger = (raw: string | undefined, fallback: number): number => {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

const nonNegativeInteger = (raw: string | undefined, fallback: number): number => {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
};

const resolveRule = (env: RuntimeEnv, prefix: string, fallback: RateLimitRule): RateLimitRule => ({
  max: positiveInteger(env[`${prefix}_RATE_LIMIT_MAX`], fallback.max),
  windowMs: positiveInteger(env[`${prefix}_RATE_LIMIT_WINDOW_MS`], fallback.windowMs),
});

export const resolveRateLimitConfig = (env: RuntimeEnv = process.env): RateLimitConfig => ({
  rules: {
    pay: resolveRule(env, "BFF_PAY", DEFAULT_RATE_LIMIT_RULES.pay),
    llm: resolveRule(env, "BFF_LLM", DEFAULT_RATE_LIMIT_RULES.llm),
    refresh: resolveRule(env, "BFF_REFRESH", DEFAULT_RATE_LIMIT_RULES.refresh),
  },
  trustedProxyHops: nonNegativeInteger(env.BFF_TRUSTED_PROXY_HOPS, 0),
});

/**
 * Client address used as the rate limit key.
 *
 * X-Forwarded-For is client-controlled unless a proxy we run wrote it. With
 * N trusted hops, each trusted proxy appends the address it saw, so the entry
 * N positions from the right is the one our outermost proxy recorded. Anything
 * to the left of that came from the client and is ignored. With 0 hops the
 * header is never read.
 */
export const resolveClientAddress = (
  request: Request,
  server: ClientAddressSource | undefined,
  trustedProxyHops: number,
): string => {
  const socketAddress = server?.requestIP?.(request)?.address ?? null;

  if (trustedProxyHops > 0) {
    const forwarded = (request.headers.get("x-forwarded-for") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (forwarded.length >= trustedProxyHops) {
      return forwarded[forwarded.length - trustedProxyHops] as string;
    }
  }

  return socketAddress ?? "unknown";
};

export const createRateLimiter = (config: RateLimitConfig): RateLimiter => {
  const now = config.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();

  const sweep = (current: number) => {
    for (const [key, entry] of windows) {
      const bucket = key.slice(0, key.indexOf(":")) as RateLimitBucket;
      if (current - entry.start >= config.rules[bucket].windowMs) windows.delete(key);
    }
  };

  return {
    consume(bucket, request, server) {
      const rule = config.rules[bucket];
      const current = now();
      const key = `${bucket}:${resolveClientAddress(request, server, config.trustedProxyHops)}`;

      if (windows.size >= SWEEP_THRESHOLD) sweep(current);

      let entry = windows.get(key);
      if (!entry || current - entry.start >= rule.windowMs) {
        entry = { start: current, count: 0 };
        windows.set(key, entry);
      }

      if (entry.count >= rule.max) {
        const remainingMs = Math.max(0, rule.windowMs - (current - entry.start));
        return rateLimited(bucket, Math.max(1, Math.ceil(remainingMs / 1000)));
      }

      entry.count += 1;
      return null;
    },
  };
};

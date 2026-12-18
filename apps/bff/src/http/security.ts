import { timingSafeEqual } from "node:crypto";

export type TokenBucketOptions = {
  capacity: number;
  refillTokens: number;
  refillIntervalMs: number;
};

export type RateLimitDecision = {
  allowed: boolean;
  retryAfterSeconds: number;
};

type Bucket = {
  tokens: number;
  updatedAt: number;
};

export class TokenBucketRateLimiter {
  readonly #buckets = new Map<string, Bucket>();
  readonly #capacity: number;
  readonly #refillTokens: number;
  readonly #refillIntervalMs: number;
  readonly #now: () => number;

  constructor(options: TokenBucketOptions, now: () => number = Date.now) {
    this.#capacity = options.capacity;
    this.#refillTokens = options.refillTokens;
    this.#refillIntervalMs = options.refillIntervalMs;
    this.#now = now;
  }

  consume(key: string): RateLimitDecision {
    if (this.#capacity <= 0) {
      return { allowed: false, retryAfterSeconds: Math.ceil(this.#refillIntervalMs / 1000) };
    }

    const nowMs = this.#now();
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.#capacity, updatedAt: nowMs };
      this.#buckets.set(key, bucket);
    }

    const elapsedMs = Math.max(0, nowMs - bucket.updatedAt);
    if (elapsedMs > 0 && this.#refillTokens > 0 && this.#refillIntervalMs > 0) {
      const refill = (elapsedMs / this.#refillIntervalMs) * this.#refillTokens;
      bucket.tokens = Math.min(this.#capacity, bucket.tokens + refill);
      bucket.updatedAt = nowMs;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    const msPerToken = this.#refillIntervalMs / Math.max(1, this.#refillTokens);
    const waitMs = (1 - bucket.tokens) * msPerToken;
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
  }

  reset() {
    this.#buckets.clear();
  }
}

export type LlmDailyQuotaOptions = {
  maxCalls: number;
  maxTokens: number;
  now?: () => number;
};

export class LlmDailyQuota {
  readonly #maxCalls: number;
  readonly #maxTokens: number;
  readonly #now: () => number;
  #dayKey = "";
  #calls = 0;
  #tokens = 0;

  constructor(options: LlmDailyQuotaOptions) {
    this.#maxCalls = options.maxCalls;
    this.#maxTokens = options.maxTokens;
    this.#now = options.now ?? Date.now;
  }

  #roll(nowMs: number) {
    const dayKey = new Date(nowMs).toISOString().slice(0, 10);
    if (dayKey !== this.#dayKey) {
      this.#dayKey = dayKey;
      this.#calls = 0;
      this.#tokens = 0;
    }
  }

  canStartCall(): boolean {
    this.#roll(this.#now());
    return this.#calls < this.#maxCalls && this.#tokens < this.#maxTokens;
  }

  recordCall(): void {
    this.#roll(this.#now());
    this.#calls += 1;
  }

  recordTokens(tokens: number): void {
    this.#roll(this.#now());
    this.#tokens += Math.max(0, Math.ceil(tokens));
  }

  snapshot() {
    this.#roll(this.#now());
    return {
      dayKey: this.#dayKey,
      calls: this.#calls,
      tokens: this.#tokens,
      maxCalls: this.#maxCalls,
      maxTokens: this.#maxTokens,
    };
  }
}

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

export class TtlCache<T> {
  readonly #entries = new Map<string, CacheEntry<T>>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0) return;
    this.#entries.set(key, { value, expiresAt: this.#now() + ttlMs });
  }

  clear(): void {
    this.#entries.clear();
  }
}

export const parseAllowedOrigins = (value: string | undefined): Set<string> =>
  new Set(
    (value ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  );

export const parseNonNegativeInteger = (value: string | undefined, fallback: number): number => {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
};

export const createPerMinuteRateLimiter = (perMinute: number): TokenBucketRateLimiter =>
  new TokenBucketRateLimiter({
    capacity: perMinute,
    refillTokens: perMinute,
    refillIntervalMs: 60_000,
  });

export const timingSafeStringEqual = (provided: string, expected: string): boolean => {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
};

export const extractClientIp = (request: Request): string => {
  const forwarded = request.headers.get("x-forwarded-for");
  const firstForwarded = forwarded?.split(",")[0]?.trim();
  if (firstForwarded) return firstForwarded;
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
};

export const extractApiKey = (request: Request): string | null => {
  const headerKey = request.headers.get("x-api-key")?.trim();
  if (headerKey) return headerKey;
  const authorization = request.headers.get("authorization");
  if (authorization?.toLowerCase().startsWith("bearer ")) {
    const token = authorization.slice(7).trim();
    if (token) return token;
  }
  return null;
};

export const estimateLlmTokens = (value: unknown): number => {
  const serialized = JSON.stringify(value);
  return Math.max(1, Math.ceil((serialized?.length ?? 0) / 4));
};

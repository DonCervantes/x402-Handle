import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBffHandler } from "../src/http";
import { fixtureAnalyticsDataSource } from "../src/data/analytics-source";
import type { BffLlmService } from "../src/data/llm";
import { knownCustomerIntelligenceAddress } from "../src/data/phase-b-demo";

const ENV_KEYS = [
  "BFF_CORS_ALLOWED_ORIGINS",
  "BFF_RATE_LIMIT_PAY_PER_MINUTE",
  "BFF_RATE_LIMIT_LLM_PER_MINUTE",
  "BFF_RATE_LIMIT_REFRESH_PER_MINUTE",
  "BFF_LLM_API_KEY",
  "BFF_LLM_DAILY_CALL_LIMIT",
  "BFF_LLM_DAILY_TOKEN_LIMIT",
  "BFF_LLM_RESPONSE_CACHE_TTL_MS",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const snapshotEnv = () =>
  Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<
    EnvKey,
    string | undefined
  >;

const restoreEnv = (snapshot: Record<EnvKey, string | undefined>) => {
  for (const key of ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) {
      delete process.env[key];
      continue;
    }
    process.env[key] = value;
  }
};

const upsellPath = `/customers/${knownCustomerIntelligenceAddress}/llm/upsell-explanation`;

const buildUpsellResponse = (
  input: Parameters<BffLlmService["generateUpsellExplanation"]>[0],
): Awaited<ReturnType<BffLlmService["generateUpsellExplanation"]>> => ({
  generatedAt: "2026-05-01T00:00:00Z",
  generatedFrom: "phase-b-llm-upsell-explanation-v1",
  address: input.address,
  sourceGeneratedAt: input.sourceGeneratedAt,
  model: {
    provider: "bedrock",
    modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
    region: "ap-northeast-1",
    promptVersion: "upsell-explanation-v1",
  },
  input: {
    signals: input.signals,
    flags: input.flags,
    reasonCodes: input.reasonCodes,
    caveats: input.caveats,
  },
  explanation: {
    summary: "Active multi-provider wallet",
    reasons: [
      "Recent activity was observed within the last 7 days.",
      "The wallet interacted with multiple providers.",
    ],
    recommendedAction: "Offer a higher-frequency plan or enterprise support package.",
    caution: "Some supporting metrics are PoC heuristics and should be reviewed first.",
  },
  provenance: "derived_insight",
  provenanceByField: {
    address: "onchain_fact",
    model: "derived_insight",
    input: "derived_insight",
    explanation: "derived_insight",
  },
  reasons: [{ provenance: "derived_insight", label: "llm explanation from upsell metrics" }],
});

const makeLlmService = (onCall: () => void = () => {}): BffLlmService => ({
  async generateUpsellExplanation(input) {
    onCall();
    return buildUpsellResponse(input);
  },
  async generateWorkflowIntentExplanation() {
    throw new Error("not used in security tests");
  },
});

const postPay = (origin?: string, ip = "203.0.113.10") =>
  new Request("http://localhost/stellar/playground/pay", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip,
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify({}),
  });

const getLlm = (path: string, apiKey?: string, extraHeaders: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, {
    headers: {
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      ...extraHeaders,
    },
  });

describe("BFF HTTP security controls", () => {
  let envSnapshot: Record<EnvKey, string | undefined>;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
  });

  test("allows CORS requests from an allowlisted origin on POST routes", async () => {
    process.env.BFF_CORS_ALLOWED_ORIGINS = "https://app.example.com";
    const handler = createBffHandler(fixtureAnalyticsDataSource, null);

    const response = await handler(postPay("https://app.example.com"));

    expect(response.status).toBe(400);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(response.headers.get("vary")).toBe("Origin");
  });

  test("rejects CORS requests from origins outside the allowlist on POST routes", async () => {
    process.env.BFF_CORS_ALLOWED_ORIGINS = "https://app.example.com";
    const handler = createBffHandler(fixtureAnalyticsDataSource, null);

    const response = await handler(postPay("https://evil.example"));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(403);
    expect(body.error).toBe("cors_origin_not_allowed");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("rejects CORS requests from origins outside the allowlist on LLM routes", async () => {
    process.env.BFF_CORS_ALLOWED_ORIGINS = "https://app.example.com";
    process.env.BFF_LLM_API_KEY = "llm-secret";
    const handler = createBffHandler(fixtureAnalyticsDataSource, makeLlmService());

    const response = await handler(
      getLlm(upsellPath, "llm-secret", { origin: "https://evil.example" }),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(403);
    expect(body.error).toBe("cors_origin_not_allowed");
  });

  test("answers preflight requests for allowlisted origins and blocks others", async () => {
    process.env.BFF_CORS_ALLOWED_ORIGINS = "https://app.example.com";
    const handler = createBffHandler(fixtureAnalyticsDataSource, null);

    const allowed = await handler(
      new Request("http://localhost/stellar/playground/pay", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
    );
    const blocked = await handler(
      new Request("http://localhost/stellar/playground/pay", {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.example",
          "access-control-request-method": "POST",
        },
      }),
    );

    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(allowed.headers.get("access-control-allow-methods")).toContain("POST");
    expect(blocked.status).toBe(403);
  });

  test("rejects LLM requests missing or using an invalid API key", async () => {
    process.env.BFF_LLM_API_KEY = "llm-secret";
    const handler = createBffHandler(fixtureAnalyticsDataSource, makeLlmService());

    const missing = await handler(getLlm(upsellPath));
    const wrong = await handler(getLlm(upsellPath, "wrong-key"));
    const missingBody = (await missing.json()) as { error: string };
    const wrongBody = (await wrong.json()) as { error: string };

    expect(missing.status).toBe(401);
    expect(missingBody.error).toBe("unauthorized");
    expect(wrong.status).toBe(401);
    expect(wrongBody.error).toBe("unauthorized");
  });

  test("accepts LLM requests with a valid API key via bearer token", async () => {
    process.env.BFF_LLM_API_KEY = "llm-secret";
    process.env.BFF_CORS_ALLOWED_ORIGINS = "https://app.example.com";
    const handler = createBffHandler(fixtureAnalyticsDataSource, makeLlmService());

    const response = await handler(
      new Request(`http://localhost${upsellPath}`, {
        headers: {
          authorization: "Bearer llm-secret",
          origin: "https://app.example.com",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
  });

  test("rate limits pay routes per client IP with 429", async () => {
    process.env.BFF_RATE_LIMIT_PAY_PER_MINUTE = "1";
    const handler = createBffHandler(fixtureAnalyticsDataSource, null);

    const first = await handler(postPay(undefined, "203.0.113.10"));
    const second = await handler(postPay(undefined, "203.0.113.10"));
    const otherIp = await handler(postPay(undefined, "203.0.113.11"));
    const secondBody = (await second.json()) as { error: string; retryAfterSeconds: number };

    expect(first.status).toBe(400);
    expect(second.status).toBe(429);
    expect(secondBody.error).toBe("rate_limited");
    expect(secondBody.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(second.headers.get("retry-after")).toBe(String(secondBody.retryAfterSeconds));
    expect(otherIp.status).toBe(400);
  });

  test("caches LLM responses per address without consuming more quota", async () => {
    process.env.BFF_LLM_API_KEY = "llm-secret";
    process.env.BFF_LLM_DAILY_CALL_LIMIT = "1";
    let calls = 0;
    const handler = createBffHandler(
      fixtureAnalyticsDataSource,
      makeLlmService(() => {
        calls += 1;
      }),
    );

    const first = await handler(getLlm(upsellPath, "llm-secret"));
    const second = await handler(getLlm(upsellPath, "llm-secret"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("returns 429 when the daily LLM call quota is exhausted", async () => {
    process.env.BFF_LLM_API_KEY = "llm-secret";
    process.env.BFF_LLM_DAILY_CALL_LIMIT = "1";
    process.env.BFF_LLM_RESPONSE_CACHE_TTL_MS = "0";
    let calls = 0;
    const handler = createBffHandler(
      fixtureAnalyticsDataSource,
      makeLlmService(() => {
        calls += 1;
      }),
    );

    const first = await handler(getLlm(upsellPath, "llm-secret"));
    const second = await handler(getLlm(upsellPath, "llm-secret"));
    const secondBody = (await second.json()) as { error: string };

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(secondBody.error).toBe("llm_quota_exceeded");
    expect(calls).toBe(1);
  });

  test("returns 429 when the daily LLM token quota is exhausted", async () => {
    process.env.BFF_LLM_API_KEY = "llm-secret";
    process.env.BFF_LLM_DAILY_TOKEN_LIMIT = "1";
    process.env.BFF_LLM_RESPONSE_CACHE_TTL_MS = "0";
    const handler = createBffHandler(fixtureAnalyticsDataSource, makeLlmService());

    const first = await handler(getLlm(upsellPath, "llm-secret"));
    const second = await handler(getLlm(upsellPath, "llm-secret"));
    const secondBody = (await second.json()) as { error: string };

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(secondBody.error).toBe("llm_quota_exceeded");
  });
});

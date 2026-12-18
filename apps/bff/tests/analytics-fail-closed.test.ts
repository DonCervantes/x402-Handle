import { afterEach, describe, expect, test } from "bun:test";
import { createBffHandler } from "../src/http";

const request = (path: string, init: RequestInit = {}) =>
  new Request(`http://localhost${path}`, init);

const runtimeMetadata = {
  commitHash: "abc123def456",
  startedAt: "2026-05-08T10:11:12.000Z",
};

const originalSource = process.env.BFF_ANALYTICS_SOURCE;
const originalAllowFallback = process.env.ALLOW_FIXTURE_FALLBACK;

const restoreEnv = () => {
  if (originalSource === undefined) {
    delete process.env.BFF_ANALYTICS_SOURCE;
  } else {
    process.env.BFF_ANALYTICS_SOURCE = originalSource;
  }
  if (originalAllowFallback === undefined) {
    delete process.env.ALLOW_FIXTURE_FALLBACK;
  } else {
    process.env.ALLOW_FIXTURE_FALLBACK = originalAllowFallback;
  }
};

const preloadFailedHandler = () =>
  createBffHandler(Promise.reject(new Error("snapshot unavailable")), null, runtimeMetadata);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  restoreEnv();
});

describe("BFF fail-closed analytics fallback (#194)", () => {
  test("production preload failure reports unavailable and serves no fixtures", async () => {
    process.env.BFF_ANALYTICS_SOURCE = "postgres";
    delete process.env.ALLOW_FIXTURE_FALLBACK;
    const handler = preloadFailedHandler();
    await settle();

    const ready = await handler(request("/ready"));
    const readyBody = (await ready.json()) as {
      status: string;
      service: string;
      analyticsStatus: string;
    };
    expect(ready.status).toBe(503);
    expect(readyBody).toEqual({
      status: "unavailable",
      service: "flovia-bff",
      analyticsStatus: "failed",
    });
    expect(ready.headers.get("x-data-mode")).toBeNull();

    const providers = await handler(request("/providers"));
    const providersBody = (await providers.json()) as { error: string };
    expect(providers.status).toBe(503);
    expect(providersBody.error).toBe("analytics_unavailable");
    expect(providers.headers.get("x-data-mode")).toBeNull();

    const health = await handler(request("/health"));
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { analyticsStatus: string };
    expect(healthBody.analyticsStatus).toBe("failed");
    expect(health.headers.get("x-data-mode")).toBeNull();
  });

  test("ALLOW_FIXTURE_FALLBACK=true opts back into serving fixtures with x-data-mode", async () => {
    process.env.BFF_ANALYTICS_SOURCE = "postgres";
    process.env.ALLOW_FIXTURE_FALLBACK = "true";
    const handler = preloadFailedHandler();
    await settle();

    const ready = await handler(request("/ready"));
    const readyBody = (await ready.json()) as {
      status: string;
      analyticsStatus: string;
    };
    expect(ready.status).toBe(200);
    expect(readyBody.status).toBe("ok");
    expect(readyBody.analyticsStatus).toBe("fallback");
    expect(ready.headers.get("x-data-mode")).toBe("fixture");

    const providers = await handler(request("/providers"));
    expect(providers.status).toBe(200);
    expect(providers.headers.get("x-data-mode")).toBe("fixture");
    const providersBody = (await providers.json()) as { providers?: unknown[] };
    expect(Array.isArray(providersBody.providers)).toBe(true);
    expect((providersBody.providers ?? []).length).toBeGreaterThan(0);
  });

  test("every response carries x-data-mode: fixture when fixtures are served", async () => {
    process.env.BFF_ANALYTICS_SOURCE = "fixture";
    delete process.env.ALLOW_FIXTURE_FALLBACK;
    const handler = preloadFailedHandler();
    await settle();

    for (const path of ["/health", "/providers", "/does-not-exist"]) {
      const response = await handler(request(path));
      expect(response.headers.get("x-data-mode"), path).toBe("fixture");
    }
  });
});

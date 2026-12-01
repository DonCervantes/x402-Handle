import { forbidden } from "./responses";

type RuntimeEnv = NodeJS.ProcessEnv;

export type CorsConfig = {
  /** Exact origins (scheme + host + port) that browsers may call the BFF from. */
  allowedOrigins: ReadonlySet<string>;
  /**
   * Only used when BFF_CORS_ALLOWED_ORIGINS is unset outside production, so a
   * local frontend on any loopback port keeps working. Always false in production.
   */
  allowLoopback: boolean;
  /** True when the allowlist is missing in production and every Origin is refused. */
  failClosed: boolean;
};

export type CorsPolicy = {
  /**
   * Returns a response that ends the request (403 for a disallowed Origin, 204
   * for an allowed preflight) or `null` when routing should continue.
   */
  check: (request: Request) => Response | null;
  /** Adds CORS headers to a routed response when the request Origin is allowed. */
  decorate: (request: Request, response: Response) => Response;
};

const ALLOWED_METHODS = "GET, POST, OPTIONS";
// Headers the frontend and MPP/x402 clients actually send.
const ALLOWED_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "x-api-key",
  "x-flovia-showcase-pay",
  "x-refresh-token",
].join(", ");
// Payment challenges and receipts travel in headers, so browsers need to read them.
const EXPOSED_HEADERS = ["payment-receipt", "retry-after", "www-authenticate"].join(", ");
const PREFLIGHT_MAX_AGE_SECONDS = "600";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const isProductionEnv = (env: RuntimeEnv) =>
  (env.NODE_ENV ?? "").trim().toLowerCase() === "production" ||
  Boolean(env.BFF_BRANCH_NAME?.trim()) ||
  Boolean(env.BFF_DEPLOY_ID?.trim());

const normalizeOrigin = (value: string): string | null => {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
};

export const resolveCorsConfig = (env: RuntimeEnv = process.env): CorsConfig => {
  const raw = env.BFF_CORS_ALLOWED_ORIGINS?.trim();
  if (raw) {
    const allowedOrigins = new Set<string>();
    for (const entry of raw.split(",")) {
      if (!entry.trim()) continue;
      const origin = normalizeOrigin(entry);
      if (!origin) {
        throw new Error(`BFF_CORS_ALLOWED_ORIGINS contains an invalid origin: "${entry.trim()}"`);
      }
      allowedOrigins.add(origin);
    }
    return { allowedOrigins, allowLoopback: false, failClosed: false };
  }

  const production = isProductionEnv(env);
  return { allowedOrigins: new Set(), allowLoopback: !production, failClosed: production };
};

const isLoopbackOrigin = (origin: string) => {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
};

const appendVary = (headers: Headers, value: string) => {
  const current = headers.get("vary");
  if (!current) {
    headers.set("vary", value);
    return;
  }
  const parts = current.split(",").map((part) => part.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase()) && !parts.includes("*")) {
    headers.set("vary", `${current}, ${value}`);
  }
};

export const createCorsPolicy = (config: CorsConfig): CorsPolicy => {
  const isAllowed = (origin: string) =>
    config.allowedOrigins.has(origin) || (config.allowLoopback && isLoopbackOrigin(origin));

  return {
    check(request) {
      const origin = request.headers.get("origin");

      if (origin === null) {
        // Not a browser cross-origin call (curl, cron, server-side fetch). CORS
        // cannot protect these; the per-IP rate limits do.
        if (request.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: { allow: ALLOWED_METHODS } });
        }
        return null;
      }

      if (!isAllowed(origin)) {
        return forbidden(
          config.failClosed
            ? "Cross-origin requests are disabled (set BFF_CORS_ALLOWED_ORIGINS to enable)."
            : "Origin is not allowed.",
        );
      }

      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": origin,
            "access-control-allow-methods": ALLOWED_METHODS,
            "access-control-allow-headers": ALLOWED_HEADERS,
            "access-control-max-age": PREFLIGHT_MAX_AGE_SECONDS,
            vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
          },
        });
      }

      return null;
    },

    decorate(request, response) {
      const origin = request.headers.get("origin");
      // Responses can be CDN-cached, so they must vary on Origin either way.
      const headers = new Headers(response.headers);
      appendVary(headers, "Origin");
      if (origin !== null && isAllowed(origin)) {
        headers.set("access-control-allow-origin", origin);
        headers.set("access-control-expose-headers", EXPOSED_HEADERS);
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
  };
};

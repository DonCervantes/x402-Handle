import {
  X402ChallengeSchema,
  x402Pay,
  type X402Challenge,
  type X402PayOpts,
  type X402PayResult,
} from "@flovia/x402-stellar";

type Network = "testnet" | "public";

type Provider = {
  id: string;
  contractId: string;
  providerId: number;
  name: string;
  endpoint: string;
  priceUsdc: number;
  ownerAccount: string;
  paymentAsset: string;
  category: string | null;
  active: boolean;
  createdAt: string;
  lastSeenAt: string | null;
};

type TrustScoreBreakdown = {
  score: number;
  components: {
    age: number;
    volume: number;
    kyb: number;
    claims: number;
    recency: number;
  };
  weights: {
    age: 0.15;
    volume: 0.3;
    kyb: 0.3;
    claims: 0.15;
    recency: 0.1;
  };
  computedAt: string;
};

type RankedProvider = {
  provider: Provider;
  trustScore: number;
  matchScore: number;
  reasons: string[];
};

type Receipt = {
  providerId: string;
  txHash: string;
  amountUsdc: string;
  memo: string;
  destination: string;
  paidAt: string;
};

type JsonRpcId = string | number;

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
};

type PayImpl = (opts: X402PayOpts) => Promise<X402PayResult>;

export type HandleMcpServerOptions = {
  secret?: string;
  network?: Network;
  bffUrl?: string;
  dailyBudgetUsdc?: number;
  fetchImpl?: typeof fetch;
  payImpl?: PayImpl;
  now?: () => Date;
};

export type HandleMcpServer = {
  callTool(name: string, args: unknown): Promise<unknown>;
  handleJsonRpc(request: JsonRpcRequest): Promise<JsonRpcResponse | null>;
};

export const toolDefinitions = [
  {
    name: "handle_discover",
    description: "Discover and rank HANDLE providers with Trust Score breakdown.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string" },
        max_price: { type: "number", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "handle_quote",
    description: "Get a provider's 402 payment challenge without paying.",
    inputSchema: {
      type: "object",
      properties: {
        provider_id: { type: "string", minLength: 1 },
        params: { type: "object", additionalProperties: true },
      },
      required: ["provider_id"],
      additionalProperties: false,
    },
  },
  {
    name: "handle_pay_and_call",
    description: "Pay a provider and return the data plus payment receipt.",
    inputSchema: {
      type: "object",
      properties: {
        provider_id: { type: "string", minLength: 1 },
        params: { type: "object", additionalProperties: true },
        max_usdc: { type: "number", exclusiveMinimum: 0 },
      },
      required: ["provider_id", "max_usdc"],
      additionalProperties: false,
    },
  },
  {
    name: "handle_receipts",
    description: "Return this MCP server's payment history.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
  },
] as const;

export function createHandleMcpServer(
  options: HandleMcpServerOptions = {},
): HandleMcpServer {
  const secret =
    options.secret ??
    process.env.HANDLE_AGENT_SECRET ??
    process.env.AGENT_SECRET ??
    "";
  if (!secret) {
    throw new Error("HANDLE_AGENT_SECRET is required");
  }

  const network = options.network ?? parseNetwork(process.env.HANDLE_NETWORK);
  const bffUrl = (options.bffUrl ?? process.env.HANDLE_BFF_URL ?? "http://localhost:3001").replace(
    /\/$/,
    "",
  );
  const dailyBudgetUsdc =
    options.dailyBudgetUsdc ??
    parseNonNegativeNumber(process.env.HANDLE_DAILY_BUDGET_USDC, "HANDLE_DAILY_BUDGET_USDC", 10);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const payImpl = options.payImpl ?? x402Pay;
  const now = options.now ?? (() => new Date());
  const dailySpent = new Map<string, number>();
  const receipts: Receipt[] = [];

  async function fetchJson(url: string): Promise<unknown> {
    const response = await fetchImpl(url);
    if (!response.ok) {
      throw new Error(`HANDLE BFF request failed (${response.status}) for ${url}`);
    }
    return response.json();
  }

  async function getProvider(providerId: string): Promise<Provider> {
    const url = `${bffUrl}/stellar/providers/${encodeURIComponent(providerId)}`;
    const raw = await fetchJson(url);
    if (!isProvider(raw)) {
      throw new Error(`HANDLE provider '${providerId}' returned an invalid response`);
    }
    return raw;
  }

  function buildProviderUrl(provider: Provider, params: Record<string, unknown>): string {
    const url = new URL(provider.endpoint);
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  async function quoteProvider(
    providerId: string,
    params: Record<string, unknown>,
  ): Promise<{ challenge: X402Challenge; url: string }> {
    const provider = await getProvider(providerId);
    const url = buildProviderUrl(provider, params);
    const response = await fetchImpl(url);
    if (response.status !== 402) {
      throw new Error(`HANDLE quote expected 402 but received ${response.status}`);
    }
    const raw = await response.json();
    return {
      challenge: X402ChallengeSchema.parse(raw),
      url,
    };
  }

  async function discover(args: unknown): Promise<unknown> {
    const category = readOptionalString(args, "category");
    const maxPrice = readOptionalNumber(args, "max_price", false);
    const query = new URLSearchParams();
    if (category !== undefined) query.set("category", category);
    if (maxPrice !== undefined) query.set("maxPriceUsdc", String(maxPrice));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const raw = await fetchJson(`${bffUrl}/stellar/recommend${suffix}`);
    if (!Array.isArray(raw) || !raw.every(isRankedProvider)) {
      throw new Error("HANDLE discovery returned an invalid response");
    }

    return Promise.all(
      raw.map(async (ranked) => {
        const intelligenceUrl =
          `${bffUrl}/stellar/providers/${encodeURIComponent(ranked.provider.id)}/intelligence`;
        const intelligence = await fetchJson(intelligenceUrl);
        if (!isProviderIntelligence(intelligence)) {
          throw new Error(
            `HANDLE trust score for '${ranked.provider.id}' returned an invalid response`,
          );
        }
        return {
          provider: ranked.provider,
          trustScore: intelligence.trustScore,
          matchScore: ranked.matchScore,
          reasons: ranked.reasons,
        };
      }),
    );
  }

  async function quote(args: unknown): Promise<unknown> {
    const providerId = readRequiredString(args, "provider_id");
    const params = readOptionalParams(args);
    return (await quoteProvider(providerId, params)).challenge;
  }

  async function payAndCall(args: unknown): Promise<unknown> {
    const providerId = readRequiredString(args, "provider_id");
    const params = readOptionalParams(args);
    const maxUsdc = readRequiredNumber(args, "max_usdc", true);
    const { challenge, url } = await quoteProvider(providerId, params);
    const challengeAmount = Number(challenge.amount);
    if (!Number.isFinite(challengeAmount) || challengeAmount <= 0) {
      throw new Error("HANDLE challenge has an invalid amount");
    }
    if (challenge.network !== network) {
      throw new Error(
        `HANDLE challenge network '${challenge.network}' does not match server network '${network}'`,
      );
    }
    if (challengeAmount > maxUsdc) {
      throw new Error(
        `HANDLE challenge amount ${challenge.amount} exceeds max_usdc ${maxUsdc}`,
      );
    }

    const day = now().toISOString().slice(0, 10);
    const spent = dailySpent.get(day) ?? 0;
    if (spent + challengeAmount > dailyBudgetUsdc) {
      throw new Error(
        `HANDLE daily budget exceeded (${spent + challengeAmount} > ${dailyBudgetUsdc} USDC)`,
      );
    }
    dailySpent.set(day, spent + challengeAmount);

    let result: X402PayResult;
    try {
      result = await payImpl({
        url,
        agentSecret: secret,
        network,
        maxAmountUsdc: maxUsdc,
        fetchImpl,
      });
    } catch (error) {
      dailySpent.set(day, spent);
      throw error;
    }
    if (!result.payment.txHash) {
      dailySpent.set(day, spent);
      throw new Error("HANDLE payment did not produce a transaction");
    }

    const receipt: Receipt = {
      providerId,
      txHash: result.payment.txHash,
      amountUsdc: result.payment.amount,
      memo: result.payment.memo,
      destination: result.payment.destination,
      paidAt: now().toISOString(),
    };
    receipts.push(receipt);

    if (result.response.status !== 200) {
      throw new Error(`HANDLE provider responded ${result.response.status} after payment`);
    }
    return { data: result.data, receipt };
  }

  async function listReceipts(args: unknown): Promise<unknown> {
    const since = readOptionalString(args, "since");
    const sinceMs = since === undefined ? undefined : parseSince(since);
    return receipts.filter((receipt) => {
      if (sinceMs === undefined) return true;
      return Date.parse(receipt.paidAt) >= sinceMs;
    });
  }

  async function callTool(name: string, args: unknown): Promise<unknown> {
    switch (name) {
      case "handle_discover":
        return discover(args);
      case "handle_quote":
        return quote(args);
      case "handle_pay_and_call":
        return payAndCall(args);
      case "handle_receipts":
        return listReceipts(args);
      default:
        throw new Error(`Unknown HANDLE tool: ${name}`);
    }
  }

  async function handleJsonRpc(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const id = request.id;
    if (request.method === "notifications/initialized") return null;
    if (request.method === "initialize") {
      const params = isRecord(request.params) ? request.params : {};
      const protocolVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "@handle/mcp-server", version: "0.1.0" },
        },
      };
    }
    if (request.method === "ping") {
      return { jsonrpc: "2.0", id: id ?? null, result: {} };
    }
    if (request.method === "tools/list") {
      return { jsonrpc: "2.0", id: id ?? null, result: { tools: toolDefinitions } };
    }
    if (request.method === "tools/call") {
      const params = isRecord(request.params) ? request.params : {};
      const name = typeof params.name === "string" ? params.name : "";
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        const result = await callTool(name, args);
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            isError: false,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "HANDLE tool failed";
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${request.method}` },
    };
  }

  return { callTool, handleJsonRpc };
}

function parseNetwork(value: string | undefined): Network {
  if (value === undefined || value === "testnet") return "testnet";
  if (value === "public") return "public";
  throw new Error("HANDLE_NETWORK must be 'testnet' or 'public'");
}

function parseNonNegativeNumber(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return parsed;
}

function parseSince(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`HANDLE receipt 'since' must be an ISO date-time`);
  }
  return parsed;
}

function readRequiredString(args: unknown, key: string): string {
  if (!isRecord(args) || typeof args[key] !== "string" || args[key].length === 0) {
    throw new Error(`HANDLE tool requires '${key}'`);
  }
  return args[key];
}

function readOptionalString(args: unknown, key: string): string | undefined {
  if (!isRecord(args) || args[key] === undefined) return undefined;
  if (typeof args[key] !== "string") {
    throw new Error(`HANDLE tool '${key}' must be a string`);
  }
  return args[key];
}

function readRequiredNumber(args: unknown, key: string, positive: boolean): number {
  if (!isRecord(args) || typeof args[key] !== "number") {
    throw new Error(`HANDLE tool requires '${key}'`);
  }
  const value = args[key];
  if (!Number.isFinite(value) || (positive ? value <= 0 : value < 0)) {
    throw new Error(`HANDLE tool '${key}' must be ${positive ? "positive" : "non-negative"}`);
  }
  return value;
}

function readOptionalNumber(args: unknown, key: string, positive: boolean): number | undefined {
  if (!isRecord(args) || args[key] === undefined) return undefined;
  return readRequiredNumber(args, key, positive);
}

function readOptionalParams(args: unknown): Record<string, unknown> {
  if (!isRecord(args) || args.params === undefined) return {};
  if (!isRecord(args.params)) {
    throw new Error("HANDLE tool 'params' must be an object");
  }
  return args.params;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is Provider {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.contractId === "string" &&
    typeof value.providerId === "number" &&
    Number.isInteger(value.providerId) &&
    typeof value.name === "string" &&
    typeof value.endpoint === "string" &&
    typeof value.priceUsdc === "number" &&
    typeof value.ownerAccount === "string" &&
    typeof value.paymentAsset === "string" &&
    (typeof value.category === "string" || value.category === null) &&
    typeof value.active === "boolean" &&
    typeof value.createdAt === "string" &&
    (typeof value.lastSeenAt === "string" || value.lastSeenAt === null)
  );
}

function isRankedProvider(value: unknown): value is RankedProvider {
  if (!isRecord(value)) return false;
  return (
    isProvider(value.provider) &&
    typeof value.trustScore === "number" &&
    Number.isFinite(value.trustScore) &&
    typeof value.matchScore === "number" &&
    Number.isFinite(value.matchScore) &&
    Array.isArray(value.reasons) &&
    value.reasons.every((reason) => typeof reason === "string")
  );
}

function isProviderIntelligence(
  value: unknown,
): value is { trustScore: TrustScoreBreakdown } {
  if (!isRecord(value) || !isRecord(value.trustScore)) return false;
  const trustScore = value.trustScore;
  return (
    typeof trustScore.score === "number" &&
    Number.isFinite(trustScore.score) &&
    trustScore.score >= 0 &&
    trustScore.score <= 100 &&
    isTrustScoreComponents(trustScore.components) &&
    isTrustScoreWeights(trustScore.weights) &&
    typeof trustScore.computedAt === "string"
  );
}

function isTrustScoreComponents(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return ["age", "volume", "kyb", "claims", "recency"].every((key) => {
    const component = value[key];
    return (
      typeof component === "number" &&
      Number.isFinite(component) &&
      component >= 0 &&
      component <= 1
    );
  });
}

function isTrustScoreWeights(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const expected = {
    age: 0.15,
    volume: 0.3,
    kyb: 0.3,
    claims: 0.15,
    recency: 0.1,
  };
  return Object.entries(expected).every(
    ([key, weight]) => value[key] === weight,
  );
}

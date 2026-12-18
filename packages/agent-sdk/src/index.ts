// Ticket 5.8 — @flovia/agent-sdk. Cliente para agentes: descubre providers en
// el registry Stellar (vía el BFF), los rankea con el Trust Score
// determinístico, y paga + consume directo contra el endpoint del provider
// usando x402-stellar (sin pasar por el BFF para el pago — el agente firma
// con su propio secret).
import type { StellarProvider } from "contracts";
import { x402Pay } from "@flovia/x402-stellar/client";
import type {
  DiscoverAndCallOpts,
  DiscoverAndCallResult,
  FloviaOpts,
  RankedStellarProvider,
  RecommendOpts,
  X402PayFn,
} from "./types";
import { AgentSessionCache } from "./sessions";

export type {
  DiscoverAndCallOpts,
  DiscoverAndCallResult,
  FloviaOpts,
  RankedStellarProvider,
  RecommendOpts,
  X402PayFn,
} from "./types";
export { AgentSessionCache, isSessionUsable } from "./sessions";
export type { AgentSessionState } from "./sessions";

const DEFAULT_BFF_URL = "http://localhost:3001";

export class Flovia {
  private readonly secret: string;
  private readonly network: "testnet" | "public";
  private readonly bffUrl: string;
  private readonly maxAmountUsdc?: number;
  private readonly payFn: X402PayFn;
  private readonly sessions = new AgentSessionCache();

  constructor(opts: FloviaOpts) {
    if (!opts.secret) throw new Error("Flovia: missing 'secret' (agent Stellar seed, S...)");
    this.secret = opts.secret;
    this.network = opts.network ?? "testnet";
    this.bffUrl = (opts.bffUrl ?? DEFAULT_BFF_URL).replace(/\/$/, "");
    this.maxAmountUsdc = opts.maxAmountUsdc;
    this.payFn = opts.payFn ?? x402Pay;
  }

  /** Catálogo completo de providers registrados en el registry Soroban. */
  async discover(): Promise<StellarProvider[]> {
    const res = await fetch(`${this.bffUrl}/stellar/providers`);
    if (!res.ok) throw new Error(`Flovia.discover: BFF respondió ${res.status}`);
    return (await res.json()) as StellarProvider[];
  }

  /** Providers rankeados por Trust Score + precio + categoría (determinístico, no IA). */
  async recommend(opts: RecommendOpts = {}): Promise<RankedStellarProvider[]> {
    const params = new URLSearchParams();
    if (opts.category) params.set("category", opts.category);
    if (opts.maxPriceUsdc !== undefined) params.set("maxPriceUsdc", String(opts.maxPriceUsdc));
    const query = params.toString() ? `?${params.toString()}` : "";
    const res = await fetch(`${this.bffUrl}/stellar/recommend${query}`);
    if (!res.ok) throw new Error(`Flovia.recommend: BFF respondió ${res.status}`);
    return (await res.json()) as RankedStellarProvider[];
  }

  /** Paga (x402-stellar, firmado con `secret`) y consume el endpoint del provider directamente. */
  async pay(
    provider: StellarProvider,
    payload?: Record<string, unknown>,
  ): Promise<DiscoverAndCallResult["payment"] & { data: unknown; elapsedMs: number }> {
    const url = new URL(provider.endpoint);
    for (const [key, value] of Object.entries(payload ?? {})) {
      url.searchParams.set(key, String(value));
    }
    const sessionKey = provider.id ?? provider.endpoint;
    const cached = this.sessions.get(sessionKey);
    const result = await this.payFn({
      url: url.toString(),
      agentSecret: this.secret,
      network: this.network,
      maxAmountUsdc: this.maxAmountUsdc,
      ...(cached ? { sessionId: cached.id } : {}),
    });
    if (result.session) {
      this.sessions.set(sessionKey, result.session);
    } else if (cached) {
      this.sessions.delete(sessionKey);
    }
    if (result.response.status !== 200) {
      throw new Error(
        `Flovia.pay: el provider respondió ${result.response.status} tras el pago x402`,
      );
    }
    return {
      txHash: result.payment.txHash,
      amountUsdc: result.payment.amount,
      memo: result.payment.memo,
      data: result.data,
      elapsedMs: result.elapsedMs,
    };
  }

  /**
   * Descubre, recomienda, paga y consume en una sola llamada — el entry
   * point principal para un agente que solo necesita "dame el mejor resultado
   * para esta necesidad, ya pagado".
   */
  async discoverAndCall(opts: DiscoverAndCallOpts): Promise<DiscoverAndCallResult> {
    const ranked = await this.recommend({ category: opts.need, maxPriceUsdc: opts.maxPrice });
    const top = ranked[0];
    if (!top) {
      throw new Error(`Flovia.discoverAndCall: no se encontró provider para need="${opts.need}"`);
    }
    const paid = await this.pay(top.provider, opts.payload);
    return {
      provider: top.provider,
      data: paid.data,
      payment: { txHash: paid.txHash, amountUsdc: paid.amountUsdc, memo: paid.memo },
      elapsedMs: paid.elapsedMs,
    };
  }
}

// code/x402-stellar-middleware/src/client.ts
//
// Helper para el lado agente: hace el GET, parsea el 402, construye y firma
// la tx Stellar, espera confirmación en Horizon, y reintenta el request con
// X-PAYMENT: <tx_hash>;memo=<memo>.
//
// Supports two payment modes, chosen automatically from challenge.accepts:
//   1. Direct USDC payment          — Operation.payment()
//   2. Path payment strict-receive  — Operation.pathPaymentStrictReceive()
//      Agent sends XLM (or EURC); DEX routes so provider receives exact USDC.
//
// Uso:
//   const data = await x402Pay({ url, agentSecret, network: "testnet" });

import {
  Horizon,
  TransactionBuilder,
  Operation,
  Asset,
  Memo,
  Keypair,
  BASE_FEE,
  Networks,
} from "@stellar/stellar-sdk";

import { X402ChallengeSchema, type X402Challenge, type PaymentMethod } from "./types";

const HORIZON_URLS = {
  testnet: "https://horizon-testnet.stellar.org",
  public:  "https://horizon.stellar.org",
};

const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public:  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

const EURC_ISSUERS = {
  testnet: "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPUTRTVKLPC7MGITXX4",
  public:  "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP",
};

// ─── Path Payment Quote ───────────────────────────────────────────────────────

export interface PathPaymentQuote {
  /** Source asset the agent will spend. */
  sourceAsset: Asset;
  /**
   * Maximum amount of the source asset to send (includes slippage buffer).
   * The actual amount spent will be ≤ this value.
   */
  sendMax: string;
  /** Intermediate DEX hops between source and USDC. May be empty. */
  path: Asset[];
  /** Exact USDC amount the destination will receive. */
  destinationAmountUsdc: string;
}

export interface QuotePathPaymentOpts {
  network: "testnet" | "public";
  /** Exact USDC amount the provider endpoint requires. */
  destinationAmountUsdc: string;
  /**
   * Source asset the agent wants to spend.
   * Defaults to XLM (native).
   */
  sourceAsset?: "XLM" | "EURC";
  /**
   * Slippage tolerance applied on top of the quoted source amount,
   * expressed as a decimal fraction (e.g. 0.005 = 0.5 %).
   * Defaults to 0.5 %.
   */
  slippage?: number;
  horizonUrl?: string;
}

/**
 * Queries Horizon /paths/strict-receive to find the cheapest DEX route that
 * delivers exactly `destinationAmountUsdc` USDC to the provider, then returns
 * the source amount plus a slippage buffer as `sendMax`.
 *
 * Returns `null` when no path exists (e.g. insufficient liquidity).
 */
export async function quotePathPayment(opts: QuotePathPaymentOpts): Promise<PathPaymentQuote | null> {
  const horizonUrl = opts.horizonUrl ?? HORIZON_URLS[opts.network];
  const server = new Horizon.Server(horizonUrl);
  const usdcIssuer = USDC_ISSUERS[opts.network];
  const slippage = opts.slippage ?? 0.005;

  // Build the source asset.
  let sourceAsset: Asset;
  const sourceKind = opts.sourceAsset ?? "XLM";
  if (sourceKind === "XLM") {
    sourceAsset = Asset.native();
  } else {
    sourceAsset = new Asset("EURC", EURC_ISSUERS[opts.network]);
  }

  const destAsset = new Asset("USDC", usdcIssuer);

  let result: Awaited<ReturnType<ReturnType<typeof server.strictReceivePaths>["call"]>>;
  try {
    result = await server
      .strictReceivePaths([sourceAsset], destAsset, opts.destinationAmountUsdc)
      .call();
  } catch {
    return null;
  }

  if (!result.records.length) return null;

  // Pick the path with the smallest source_amount (best rate).
  const best = result.records.reduce((a, b) =>
    Number(a.source_amount) <= Number(b.source_amount) ? a : b
  );

  // Apply slippage buffer to sendMax.
  const rawSendMax = Number(best.source_amount);
  const sendMaxWithSlippage = rawSendMax * (1 + slippage);
  // Stellar amounts have 7 decimal places.
  const sendMax = sendMaxWithSlippage.toFixed(7);

  // Convert the hop path from raw Horizon records to Asset objects.
  const hopPath: Asset[] = (best.path ?? []).map((hop: { asset_type: string; asset_code?: string; asset_issuer?: string }) =>
    hop.asset_type === "native"
      ? Asset.native()
      : new Asset(hop.asset_code!, hop.asset_issuer!)
  );

  return {
    sourceAsset,
    sendMax,
    path: hopPath,
    destinationAmountUsdc: opts.destinationAmountUsdc,
  };
}

// ─── x402Pay ─────────────────────────────────────────────────────────────────

export interface X402PayOpts {
  /** URL del recurso protegido */
  url: string;
  /** Secret seed (S...) del agente que paga */
  agentSecret: string;
  network: "testnet" | "public";
  /** Opcional: method, headers, body para el request original */
  fetchInit?: RequestInit;
  /** Opcional: factory de fetch (default: globalThis.fetch) */
  fetchImpl?: typeof fetch;
  /** Opcional: máximo monto que el agente está dispuesto a pagar (USDC) */
  maxAmountUsdc?: number;
  /** Opcional: timeout de espera de confirmación on-chain en ms (default 30s) */
  confirmationTimeoutMs?: number;
  /**
   * Preferred source asset for path payments when the challenge offers them.
   * When the challenge advertises both XLM and EURC path options, this picks
   * which one to attempt first. Defaults to "XLM".
   */
  preferredSourceAsset?: "XLM" | "EURC";
  /**
   * Slippage tolerance for path payments (decimal fraction, default 0.005 = 0.5 %).
   */
  pathPaymentSlippage?: number;
}

export interface X402PayResult {
  /** Respuesta final del recurso, ya servido */
  response: Response;
  /** Body parseado si es JSON */
  data?: unknown;
  /** Info de la tx que pagó */
  payment: {
    txHash: string;
    amount: string;
    memo: string;
    destination: string;
    /** "payment" for direct USDC; "path_payment_strict_receive" for DEX path */
    operationType: "payment" | "path_payment_strict_receive";
  };
  /** ms desde inicio hasta data recibida */
  elapsedMs: number;
}

export async function x402Pay(opts: X402PayOpts): Promise<X402PayResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const horizonUrl = HORIZON_URLS[opts.network];
  const networkPassphrase = opts.network === "public" ? Networks.PUBLIC : Networks.TESTNET;
  const server = new Horizon.Server(horizonUrl);

  const t0 = Date.now();

  // 1) Request inicial — esperamos 402
  const firstRes = await fetchImpl(opts.url, opts.fetchInit);
  if (firstRes.status !== 402) {
    const data = await tryJson(firstRes);
    return {
      response: firstRes,
      data,
      payment: { txHash: "", amount: "0", memo: "", destination: "", operationType: "payment" },
      elapsedMs: Date.now() - t0,
    };
  }

  // 2) Parsear challenge
  const challengeRaw = await firstRes.json();
  const challenge: X402Challenge = X402ChallengeSchema.parse(challengeRaw);

  // 3) Guard rail: max amount
  if (opts.maxAmountUsdc != null && Number(challenge.amount) > opts.maxAmountUsdc) {
    throw new Error(
      `x402Pay: challenge amount ${challenge.amount} exceeds maxAmountUsdc ${opts.maxAmountUsdc}`
    );
  }

  // 4) Decide payment mode.
  //    Prefer path payment when the challenge advertises it and the agent
  //    has a preferred source asset that matches one of the accepts entries.
  const pathMethod = pickPathMethod(challenge.accepts, opts.preferredSourceAsset ?? "XLM");

  const keypair = Keypair.fromSecret(opts.agentSecret);
  const sourceAccount = await server.loadAccount(keypair.publicKey());
  const usdcIssuer = USDC_ISSUERS[opts.network];
  const usdc = new Asset("USDC", usdcIssuer);

  let operationType: "payment" | "path_payment_strict_receive";
  let tx: ReturnType<TransactionBuilder["build"]>;

  if (pathMethod) {
    // 4a) Path payment strict-receive: agent spends source asset, DEX delivers USDC.
    const sourceKind: "XLM" | "EURC" = pathMethod.asset === "XLM" ? "XLM" : "EURC";
    const quote = await quotePathPayment({
      network: opts.network,
      destinationAmountUsdc: challenge.amount,
      sourceAsset: sourceKind,
      slippage: opts.pathPaymentSlippage,
      horizonUrl,
    });

    if (!quote) {
      throw new Error(
        `x402Pay: no DEX path found for ${sourceKind} → USDC ${challenge.amount} on ${opts.network}`
      );
    }

    tx = new TransactionBuilder(sourceAccount, { fee: BASE_FEE, networkPassphrase })
      .addOperation(
        Operation.pathPaymentStrictReceive({
          sendAsset: quote.sourceAsset,
          sendMax: quote.sendMax,
          destination: challenge.destination,
          destAsset: usdc,
          destAmount: challenge.amount,
          path: quote.path,
        })
      )
      .addMemo(Memo.text(challenge.memo))
      .setTimeout(60)
      .build();

    operationType = "path_payment_strict_receive";
  } else {
    // 4b) Direct USDC payment.
    tx = new TransactionBuilder(sourceAccount, { fee: BASE_FEE, networkPassphrase })
      .addOperation(
        Operation.payment({
          destination: challenge.destination,
          asset: usdc,
          amount: challenge.amount,
        })
      )
      .addMemo(Memo.text(challenge.memo))
      .setTimeout(60)
      .build();

    operationType = "payment";
  }

  tx.sign(keypair);

  // 5) Submit y esperar finalidad
  const submitResult = await server.submitTransaction(tx);
  const txHash = submitResult.hash;

  // 6) Reintentar el request original con X-PAYMENT
  const headers = new Headers(opts.fetchInit?.headers ?? {});
  headers.set("X-PAYMENT", `${txHash};memo=${challenge.memo}`);

  const secondRes = await fetchImpl(opts.url, { ...opts.fetchInit, headers });
  const data = await tryJson(secondRes);

  return {
    response: secondRes,
    data,
    payment: {
      txHash,
      amount: challenge.amount,
      memo: challenge.memo,
      destination: challenge.destination,
      operationType,
    },
    elapsedMs: Date.now() - t0,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * From the challenge's `accepts` array, finds the first path payment method
 * matching the agent's preferred source asset. Returns `null` when the agent
 * should fall back to a direct USDC payment.
 */
function pickPathMethod(
  accepts: X402Challenge["accepts"],
  preferred: "XLM" | "EURC"
): Extract<PaymentMethod, { via: "path_payment_strict_receive" }> | null {
  if (!accepts?.length) return null;

  // Try preferred asset first.
  const match = accepts.find(
    (m): m is Extract<PaymentMethod, { via: "path_payment_strict_receive" }> =>
      "via" in m && m.via === "path_payment_strict_receive" && m.asset === preferred
  );
  if (match) return match;

  // Fall back to any available path payment method.
  return (
    (accepts.find(
      (m): m is Extract<PaymentMethod, { via: "path_payment_strict_receive" }> =>
        "via" in m && m.via === "path_payment_strict_receive"
    ) ?? null)
  );
}

async function tryJson(res: Response): Promise<unknown | undefined> {
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    try { return await res.json(); } catch { return undefined; }
  }
  return undefined;
}

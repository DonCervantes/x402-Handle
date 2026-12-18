// code/x402-stellar-middleware/src/client.ts
//
// Helper para el lado agente: hace el GET, parsea el 402, construye y firma
// la tx Stellar (USDC payment con memo del challenge), espera confirmación
// en Horizon, y reintenta el request con X-PAYMENT: <tx_hash>;memo=<memo>.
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

import { X402ChallengeSchema, type X402Challenge } from "./types";

const HORIZON_URLS = {
  testnet: "https://horizon-testnet.stellar.org",
  public:  "https://horizon.stellar.org",
};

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
  /** Optional server-issued payment session id to reuse before paying again. */
  sessionId?: string;
}

export interface X402SessionInfo {
  id: string;
  expiresAt: string;
  remainingCalls: number | null;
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
  };
  /** Present when the provider advertised/activated a paid session. */
  session?: X402SessionInfo;
  /** ms desde inicio hasta data recibida */
  elapsedMs: number;
}

export async function x402Pay(opts: X402PayOpts): Promise<X402PayResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const horizonUrl = HORIZON_URLS[opts.network];
  const networkPassphrase = opts.network === "public" ? Networks.PUBLIC : Networks.TESTNET;
  const server = new Horizon.Server(horizonUrl);

  const t0 = Date.now();

  // 1) Request inicial — esperamos 402 (o 200 si ya traemos una sesión activa)
  const initialHeaders = new Headers(opts.fetchInit?.headers ?? {});
  if (opts.sessionId) initialHeaders.set("X-PAYMENT-SESSION", opts.sessionId);
  const firstRes = await fetchImpl(opts.url, {
    ...opts.fetchInit,
    headers: initialHeaders,
  });
  const firstSession = parseSessionHeaders(firstRes.headers);
  if (firstRes.status !== 402) {
    // El endpoint no estaba protegido, o ya nos sirvió (p.ej. sesión vigente)
    const data = await tryJson(firstRes);
    return {
      response: firstRes,
      data,
      payment: { txHash: "", amount: "0", memo: "", destination: "" },
      ...(firstSession ? { session: firstSession } : {}),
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

  // 4) Construir y firmar la transacción
  const keypair = Keypair.fromSecret(opts.agentSecret);
  const sourceAccount = await server.loadAccount(keypair.publicKey());

  const usdc = new Asset(challenge.asset.code, challenge.asset.issuer);

  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase,
  })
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

  tx.sign(keypair);

  // 5) Submit y esperar finalidad
  const submitResult = await server.submitTransaction(tx);
  const txHash = submitResult.hash;

  // 6) Reintentar el request original con X-PAYMENT
  const headers = new Headers(opts.fetchInit?.headers ?? {});
  headers.set("X-PAYMENT", `${txHash};memo=${challenge.memo}`);

  const secondRes = await fetchImpl(opts.url, {
    ...opts.fetchInit,
    headers,
  });

  const data = await tryJson(secondRes);
  const session = parseSessionHeaders(secondRes.headers);

  return {
    response: secondRes,
    data,
    payment: {
      txHash,
      amount: challenge.amount,
      memo: challenge.memo,
      destination: challenge.destination,
    },
    ...(session ? { session } : {}),
    elapsedMs: Date.now() - t0,
  };
}

function parseSessionHeaders(headers: Headers): X402SessionInfo | undefined {
  const id = headers.get("x-payment-session")?.trim();
  const expiresAt = headers.get("x-payment-session-expires-at")?.trim();
  if (!id || !expiresAt) return undefined;
  const remainingRaw = headers.get("x-payment-session-remaining");
  const remainingCalls =
    remainingRaw === null || remainingRaw.trim() === ""
      ? null
      : Number.parseInt(remainingRaw, 10);
  return {
    id,
    expiresAt,
    remainingCalls: remainingCalls !== null && Number.isFinite(remainingCalls) ? remainingCalls : null,
  };
}

async function tryJson(res: Response): Promise<unknown | undefined> {
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    try { return await res.json(); } catch { return undefined; }
  }
  return undefined;
}

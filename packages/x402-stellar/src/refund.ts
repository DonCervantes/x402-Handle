import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { Account } from "@stellar/stellar-sdk";

const HORIZON_URLS = {
  testnet: "https://horizon-testnet.stellar.org",
  public: "https://horizon.stellar.org",
} as const;

export type RefundNetwork = "testnet" | "public";

export interface BuildRefundTransactionOpts {
  sourceAccount: Account;
  payer: string;
  amountUsdc: string;
  usdcIssuer: string;
  memo: string;
  network: RefundNetwork;
}

/**
 * Builds a provider-funded USDC refund to the original payer.
 * The original payment memo is reused to keep the refund linked to the payment.
 */
export function buildRefundTransaction(opts: BuildRefundTransactionOpts) {
  const networkPassphrase = opts.network === "public" ? Networks.PUBLIC : Networks.TESTNET;
  const usdc = new Asset("USDC", opts.usdcIssuer);

  return new TransactionBuilder(opts.sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: opts.payer,
        asset: usdc,
        amount: opts.amountUsdc,
      })
    )
    .addMemo(Memo.text(opts.memo))
    .setTimeout(60)
    .build();
}

export interface SubmitRefundOpts {
  refundSecret: string;
  payer: string;
  amountUsdc: string;
  usdcIssuer: string;
  memo: string;
  network: RefundNetwork;
  horizonUrl?: string;
}

/** Signs and submits a refund from the configured provider-funded account. */
export async function submitUsdcRefund(opts: SubmitRefundOpts): Promise<string> {
  const server = new Horizon.Server(opts.horizonUrl ?? HORIZON_URLS[opts.network]);
  const refundAccount = Keypair.fromSecret(opts.refundSecret);
  const sourceAccount = await server.loadAccount(refundAccount.publicKey());

  const transaction = buildRefundTransaction({
    sourceAccount,
    payer: opts.payer,
    amountUsdc: opts.amountUsdc,
    usdcIssuer: opts.usdcIssuer,
    memo: opts.memo,
    network: opts.network,
  });

  transaction.sign(refundAccount);
  const result = await server.submitTransaction(transaction);
  return result.hash;
}

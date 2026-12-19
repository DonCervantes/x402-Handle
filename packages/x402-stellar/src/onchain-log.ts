// Ticket 3.6 — loguea un pago verificado en el registry on-chain (Soroban).
// Llamado opcionalmente desde server.ts después de verificar un pago x402.
// log_payment exige la firma del owner del provider o de un logger allowlisted
// por el admin (ver contracts/soroban-registry). El firmante se pasa como
// `caller`; el contrato valida la autorización y la unicidad de `tx_hash`.

import {
  rpc,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  Networks,
  Keypair,
  Address,
  nativeToScVal,
} from "@stellar/stellar-sdk";

export interface OnChainLogOpts {
  contractId: string;
  providerId: bigint;
  callerSecret: string;
  sorobanUrl?: string;
  network?: "testnet" | "public";
}

export async function logPaymentOnChain(
  opts: OnChainLogOpts,
  payment: { txHash: string; payer: string; amount: string }
): Promise<void> {
  const sorobanUrl =
    opts.sorobanUrl ??
    (opts.network === "public" ? "https://soroban.stellar.org" : "https://soroban-testnet.stellar.org");
  const networkPassphrase = opts.network === "public" ? Networks.PUBLIC : Networks.TESTNET;

  const server = new rpc.Server(sorobanUrl);
  const caller = Keypair.fromSecret(opts.callerSecret);
  const contract = new Contract(opts.contractId);

  const account = await server.getAccount(caller.publicKey());
  const amountStroops = BigInt(Math.round(Number(payment.amount) * 10_000_000));
  const txHashBytes = Buffer.from(payment.txHash, "hex");

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(
      contract.call(
        "log_payment",
        nativeToScVal(Address.fromString(caller.publicKey()), { type: "address" }),
        nativeToScVal(opts.providerId, { type: "u64" }),
        nativeToScVal(Address.fromString(payment.payer), { type: "address" }),
        nativeToScVal(amountStroops, { type: "u64" }),
        nativeToScVal(txHashBytes, { type: "bytes" })
      )
    )
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(caller);

  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status === "ERROR") {
    throw new Error(`log_payment sendTransaction failed: ${JSON.stringify(sendRes.errorResult)}`);
  }

  let getRes = await server.getTransaction(sendRes.hash);
  while (getRes.status === "NOT_FOUND") {
    await new Promise((r) => setTimeout(r, 1000));
    getRes = await server.getTransaction(sendRes.hash);
  }
  if (getRes.status !== "SUCCESS") {
    throw new Error(`log_payment tx failed: ${JSON.stringify(getRes)}`);
  }
}

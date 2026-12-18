import { describe, expect, test } from "bun:test";
import { Account, Keypair } from "@stellar/stellar-sdk";
import { buildRefundTransaction } from "../src/refund";

describe("buildRefundTransaction", () => {
  test("sends the refund to the original payer and reuses the payment memo", () => {
    const refundAccount = Keypair.random();
    const payer = Keypair.random().publicKey();
    const issuer = Keypair.random().publicKey();
    const memo = "fl-original01";
    const sourceAccount = new Account(refundAccount.publicKey(), "1");

    const transaction = buildRefundTransaction({
      sourceAccount,
      payer,
      amountUsdc: "0.005",
      usdcIssuer: issuer,
      memo,
      network: "testnet",
    });

    const operation = transaction.operations[0] as {
      destination: string;
      amount: string;
      asset: { code: string; issuer: string };
    };

    expect(operation.destination).toBe(payer);
    expect(operation.amount).toBe("0.005");
    expect(operation.asset.code).toBe("USDC");
    expect(operation.asset.issuer).toBe(issuer);
    expect(transaction.memo.value).toBe(memo);
  });
});

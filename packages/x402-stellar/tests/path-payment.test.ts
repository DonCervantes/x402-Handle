import { describe, expect, test, beforeEach } from "bun:test";
import { Asset } from "@stellar/stellar-sdk";
import {
  PaymentMethodSchema,
  X402ChallengeSchema,
  type PaymentMethod,
  type X402Challenge,
} from "../src/types";
import { quotePathPayment, type QuotePathPaymentOpts } from "../src/client";

// ─── PaymentMethodSchema ──────────────────────────────────────────────────────

describe("PaymentMethodSchema", () => {
  test("accepts direct USDC method", () => {
    expect(() => PaymentMethodSchema.parse({ asset: "USDC" })).not.toThrow();
  });

  test("accepts XLM path payment method", () => {
    const m = PaymentMethodSchema.parse({
      asset: "XLM",
      via: "path_payment_strict_receive",
    });
    expect(m.asset).toBe("XLM");
    expect((m as any).via).toBe("path_payment_strict_receive");
  });

  test("accepts EURC path payment method with issuer", () => {
    const m = PaymentMethodSchema.parse({
      asset: "EURC",
      via: "path_payment_strict_receive",
      issuer: "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPUTRTVKLPC7MGITXX4",
    });
    expect(m.asset).toBe("EURC");
  });

  test("rejects EURC without issuer", () => {
    expect(() =>
      PaymentMethodSchema.parse({ asset: "EURC", via: "path_payment_strict_receive" })
    ).toThrow();
  });

  test("rejects unknown asset", () => {
    expect(() =>
      PaymentMethodSchema.parse({ asset: "BTC", via: "path_payment_strict_receive" })
    ).toThrow();
  });

  test("rejects XLM without via field", () => {
    expect(() => PaymentMethodSchema.parse({ asset: "XLM" })).toThrow();
  });
});

// ─── X402ChallengeSchema accepts array ───────────────────────────────────────

const BASE_CHALLENGE = {
  version: "x402-stellar-1" as const,
  network: "testnet" as const,
  asset: {
    code: "USDC" as const,
    issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  },
  amount: "0.005",
  destination: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  memo: "fl-test",
  expires_at: "2030-01-01T00:00:00.000Z",
};

describe("X402ChallengeSchema accepts field", () => {
  test("parses challenge without accepts (backward compat)", () => {
    const c = X402ChallengeSchema.parse(BASE_CHALLENGE);
    expect(c.accepts).toBeUndefined();
  });

  test("parses challenge with USDC-only accepts", () => {
    const c = X402ChallengeSchema.parse({
      ...BASE_CHALLENGE,
      accepts: [{ asset: "USDC" }],
    });
    expect(c.accepts).toHaveLength(1);
    expect(c.accepts![0].asset).toBe("USDC");
  });

  test("parses challenge with XLM path payment in accepts", () => {
    const c = X402ChallengeSchema.parse({
      ...BASE_CHALLENGE,
      accepts: [
        { asset: "USDC" },
        { asset: "XLM", via: "path_payment_strict_receive" },
      ],
    });
    expect(c.accepts).toHaveLength(2);
    expect(c.accepts![1].asset).toBe("XLM");
  });

  test("rejects accepts with invalid method", () => {
    expect(() =>
      X402ChallengeSchema.parse({
        ...BASE_CHALLENGE,
        accepts: [{ asset: "BTC" }],
      })
    ).toThrow();
  });
});

// ─── quotePathPayment — unit tests with mocked Horizon ───────────────────────
//
// quotePathPayment() calls `new Horizon.Server(url).strictReceivePaths().call()`.
// We replace the Horizon.Server constructor to inject a fake, keeping tests
// fully offline.

import { Horizon } from "@stellar/stellar-sdk";

type FakeRecord = {
  source_amount: string;
  path: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
};

function makeFakeServer(records: FakeRecord[]) {
  return {
    strictReceivePaths: (_src: unknown, _dest: unknown, _amt: unknown) => ({
      call: async () => ({ records }),
    }),
  };
}

// Save original and restore after each test.
let originalServer: typeof Horizon.Server;
beforeEach(() => {
  originalServer = Horizon.Server;
});

// Helper: temporarily replace Horizon.Server for the duration of a test.
function withFakeHorizon(records: FakeRecord[], fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    (Horizon as any).Server = function () {
      return makeFakeServer(records);
    };
    try {
      await fn();
    } finally {
      (Horizon as any).Server = originalServer;
    }
  };
}

const QUOTE_OPTS: QuotePathPaymentOpts = {
  network: "testnet",
  destinationAmountUsdc: "0.005",
  sourceAsset: "XLM",
};

describe("quotePathPayment", () => {
  test(
    "returns null when Horizon returns no records",
    withFakeHorizon([], async () => {
      const result = await quotePathPayment(QUOTE_OPTS);
      expect(result).toBeNull();
    })
  );

  test(
    "picks the best (cheapest) record when multiple paths are returned",
    withFakeHorizon(
      [
        { source_amount: "12.0000000", path: [] },
        { source_amount: "9.5000000",  path: [] },  // cheapest
        { source_amount: "15.0000000", path: [] },
      ],
      async () => {
        const result = await quotePathPayment(QUOTE_OPTS);
        expect(result).not.toBeNull();
        // sendMax should be based on 9.5 + 0.5% slippage
        const expected = (9.5 * 1.005).toFixed(7);
        expect(result!.sendMax).toBe(expected);
      }
    )
  );

  test(
    "applies default 0.5% slippage to sendMax",
    withFakeHorizon([{ source_amount: "10.0000000", path: [] }], async () => {
      const result = await quotePathPayment(QUOTE_OPTS);
      expect(result).not.toBeNull();
      expect(result!.sendMax).toBe((10 * 1.005).toFixed(7));
    })
  );

  test(
    "applies custom slippage",
    withFakeHorizon([{ source_amount: "10.0000000", path: [] }], async () => {
      const result = await quotePathPayment({ ...QUOTE_OPTS, slippage: 0.01 });
      expect(result).not.toBeNull();
      expect(result!.sendMax).toBe((10 * 1.01).toFixed(7));
    })
  );

  test(
    "returns XLM as sourceAsset for XLM quotes",
    withFakeHorizon([{ source_amount: "10.0000000", path: [] }], async () => {
      const result = await quotePathPayment(QUOTE_OPTS);
      expect(result!.sourceAsset.isNative()).toBe(true);
    })
  );

  test(
    "returns EURC asset for EURC quotes",
    withFakeHorizon([{ source_amount: "5.0000000", path: [] }], async () => {
      const result = await quotePathPayment({ ...QUOTE_OPTS, sourceAsset: "EURC" });
      expect(result!.sourceAsset.isNative()).toBe(false);
      expect(result!.sourceAsset.getCode()).toBe("EURC");
    })
  );

  test(
    "converts non-empty path hops to Asset objects",
    withFakeHorizon(
      [
        {
          source_amount: "10.0000000",
          path: [
            {
              asset_type: "credit_alphanum4",
              asset_code: "yXLM",
              asset_issuer: "GARDNV3Q7YGT4AKSDF25LT32YSCCW4EV22Y2TV3I2PU2MMXJTEDL5T55",
            },
            { asset_type: "native" },
          ],
        },
      ],
      async () => {
        const result = await quotePathPayment(QUOTE_OPTS);
        expect(result!.path).toHaveLength(2);
        expect(result!.path[0].getCode()).toBe("yXLM");
        expect(result!.path[1].isNative()).toBe(true);
      }
    )
  );

  test(
    "returns null when Horizon throws",
    withFakeHorizon([], async () => {
      (Horizon as any).Server = function () {
        return {
          strictReceivePaths: () => ({
            call: async () => { throw new Error("network error"); },
          }),
        };
      };
      const result = await quotePathPayment(QUOTE_OPTS);
      expect(result).toBeNull();
    })
  );

  test(
    "passes destinationAmountUsdc through unchanged",
    withFakeHorizon([{ source_amount: "10.0000000", path: [] }], async () => {
      const result = await quotePathPayment({ ...QUOTE_OPTS, destinationAmountUsdc: "1.2345" });
      expect(result!.destinationAmountUsdc).toBe("1.2345");
    })
  );
});

// ─── pickPathMethod (via x402Pay internal logic) ──────────────────────────────
//
// We test the selection logic indirectly through the exported types by
// verifying the accepts array structure the client would receive.

describe("accepts-array selection logic (structural)", () => {
  const challengeWithXlm: X402Challenge = X402ChallengeSchema.parse({
    ...BASE_CHALLENGE,
    accepts: [
      { asset: "USDC" },
      { asset: "XLM", via: "path_payment_strict_receive" },
    ],
  });

  const challengeWithEurc: X402Challenge = X402ChallengeSchema.parse({
    ...BASE_CHALLENGE,
    accepts: [
      { asset: "USDC" },
      {
        asset: "EURC",
        via: "path_payment_strict_receive",
        issuer: "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPUTRTVKLPC7MGITXX4",
      },
    ],
  });

  const challengeDirectOnly: X402Challenge = X402ChallengeSchema.parse(BASE_CHALLENGE);

  test("challenge with XLM path payment has correct accepts entry", () => {
    const xlmEntry = challengeWithXlm.accepts?.find((m) => m.asset === "XLM");
    expect(xlmEntry).toBeDefined();
    expect((xlmEntry as any).via).toBe("path_payment_strict_receive");
  });

  test("challenge with EURC path payment has correct accepts entry", () => {
    const eurcEntry = challengeWithEurc.accepts?.find((m) => m.asset === "EURC");
    expect(eurcEntry).toBeDefined();
    expect((eurcEntry as any).via).toBe("path_payment_strict_receive");
  });

  test("challenge without accepts falls back to direct USDC", () => {
    // When accepts is absent, no path method is advertised.
    const pathMethods = challengeDirectOnly.accepts?.filter(
      (m): m is Extract<PaymentMethod, { via: "path_payment_strict_receive" }> =>
        "via" in m && m.via === "path_payment_strict_receive"
    );
    expect(pathMethods ?? []).toHaveLength(0);
  });

  test("challenge always includes USDC in accepts when accepts is present", () => {
    const hasUsdc = challengeWithXlm.accepts?.some((m) => m.asset === "USDC");
    expect(hasUsdc).toBe(true);
  });
});

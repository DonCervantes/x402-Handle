import type { ProbeStatus } from "contracts";
import { z } from "zod";

export const X402_CHALLENGE_VERSION = "x402-stellar-1";

export const STELLAR_ACCOUNT_PATTERN = /^G[A-Z2-7]{55}$/;

// Same issuers used by packages/x402-stellar middleware.
export const USDC_ISSUERS = {
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  public: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
} as const;

export const ProbeChallengeSchema = z
  .object({
    version: z.literal(X402_CHALLENGE_VERSION),
    network: z.enum(["testnet", "public"]),
    asset: z
      .object({
        code: z.string().min(1),
        issuer: z.string().regex(STELLAR_ACCOUNT_PATTERN),
      })
      .strict(),
    amount: z.string().min(1),
    destination: z.string().regex(STELLAR_ACCOUNT_PATTERN),
    memo: z.string().min(1).max(28),
    expires_at: z.string().datetime(),
  })
  .strict();

export type ProbeChallenge = z.infer<typeof ProbeChallengeSchema>;

export interface ProbeChallengeTarget {
  priceUsdc: number;
  ownerAccount: string;
  paymentAsset: string;
}

export type ChallengeMismatchStatus = Extract<
  ProbeStatus,
  "destination_mismatch" | "asset_mismatch" | "price_mismatch"
>;

export type ChallengeMatchResult =
  | { ok: true }
  | { ok: false; status: ChallengeMismatchStatus; detail: string };

const DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;
// Half of the smallest Stellar USDC unit (1 stroop = 10^-7).
const PRICE_TOLERANCE = 1e-7;

export function parseProbeChallenge(payload: unknown): ProbeChallenge | null {
  const parsed = ProbeChallengeSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export function matchProbeChallenge(
  challenge: ProbeChallenge,
  target: ProbeChallengeTarget,
): ChallengeMatchResult {
  if (challenge.destination !== target.ownerAccount) {
    return {
      ok: false,
      status: "destination_mismatch",
      detail: `Challenge destination ${challenge.destination} does not match registry owner ${target.ownerAccount}`,
    };
  }

  if (challenge.asset.code !== target.paymentAsset) {
    return {
      ok: false,
      status: "asset_mismatch",
      detail: `Challenge asset code ${challenge.asset.code} does not match registry asset ${target.paymentAsset}`,
    };
  }
  if (challenge.asset.code === "USDC") {
    const expectedIssuer = USDC_ISSUERS[challenge.network];
    if (challenge.asset.issuer !== expectedIssuer) {
      return {
        ok: false,
        status: "asset_mismatch",
        detail: `Challenge USDC issuer ${challenge.asset.issuer} does not match ${challenge.network} issuer`,
      };
    }
  }

  const amountRaw = challenge.amount.trim();
  const amount = Number(amountRaw);
  if (
    !DECIMAL_PATTERN.test(amountRaw) ||
    !Number.isFinite(amount) ||
    Math.abs(amount - target.priceUsdc) > PRICE_TOLERANCE
  ) {
    return {
      ok: false,
      status: "price_mismatch",
      detail: `Challenge amount ${challenge.amount} does not match registry price ${target.priceUsdc}`,
    };
  }

  return { ok: true };
}

export function isMismatchStatus(status: ProbeStatus): status is ChallengeMismatchStatus {
  return (
    status === "destination_mismatch" || status === "asset_mismatch" || status === "price_mismatch"
  );
}

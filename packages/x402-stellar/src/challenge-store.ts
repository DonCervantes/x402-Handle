// packages/x402-stellar/src/challenge-store.ts
//
// Server-side store for issued x402 challenges.
//
// Every challenge the middleware issues is stored here, keyed by its memo.
// On verification the memo is looked up; unknown, expired, or already-consumed
// memos are rejected before Horizon is ever queried.
//
// The interface is intentionally compatible with ReplayCache so that a single
// backing store (Redis, Postgres, etc.) can serve both roles.

export interface StoredChallenge {
  memo: string;
  amount: string;
  destination: string;
  /** The request path this challenge was issued for (e.g. "/api/data"). */
  resource: string;
  /** ISO-8601 datetime string — copied verbatim from the issued challenge. */
  expires_at: string;
  /** Whether this challenge has already been successfully redeemed. */
  consumed: boolean;
}

export interface ChallengeStore {
  /** Persist a newly issued challenge. */
  set(memo: string, challenge: StoredChallenge): void;
  /** Retrieve a challenge by memo, or undefined if unknown / already purged. */
  get(memo: string): StoredChallenge | undefined;
  /** Mark a challenge as consumed so it cannot be replayed. */
  consume(memo: string): void;
  /** Number of live entries (for testing / health checks). */
  size(): number;
}

/**
 * In-memory ChallengeStore.
 *
 * Entries are purged lazily when they are accessed after their expiry time.
 * For multi-instance deployments replace this with a Redis- or DB-backed
 * implementation that satisfies the same interface.
 */
export function createChallengeStore(): ChallengeStore {
  const store = new Map<string, StoredChallenge>();

  function isExpired(entry: StoredChallenge): boolean {
    return Date.now() > new Date(entry.expires_at).getTime();
  }

  return {
    set(memo: string, challenge: StoredChallenge): void {
      store.set(memo, challenge);
    },

    get(memo: string): StoredChallenge | undefined {
      const entry = store.get(memo);
      if (!entry) return undefined;
      // Lazily purge expired challenges on access.
      if (isExpired(entry)) {
        store.delete(memo);
        return undefined;
      }
      return entry;
    },

    consume(memo: string): void {
      const entry = store.get(memo);
      if (entry) {
        store.set(memo, { ...entry, consumed: true });
      }
    },

    size(): number {
      return store.size;
    },
  };
}

/** Default singleton — suitable for single-process deployments. */
export const defaultChallengeStore = createChallengeStore();

// Payment sessions (#136/#165): one verified USDC settlement covers N calls
// and/or a time window. Session ids are challenge memos issued by the server;
// a client can only activate a pending session it was given in a 402 body.

export interface PendingSession {
  id: string;
  scope: string;
  destination: string;
  amount: string;
  maxCalls: number | null;
  windowSec: number;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface PaymentSession {
  id: string;
  scope: string;
  destination: string;
  payer: string;
  amount: string;
  txHash: string;
  createdAtMs: number;
  expiresAtMs: number;
  maxCalls: number | null;
  callsUsed: number;
}

export type SessionActivateResult =
  | { ok: true; session: PaymentSession }
  | { ok: false; reason: "challenge_expired" | "session_scope_mismatch" };

export type SessionConsumeResult =
  | { ok: true; session: PaymentSession }
  | {
      ok: false;
      reason:
        | "session_not_found"
        | "session_expired"
        | "session_scope_mismatch"
        | "session_exhausted";
    };

export interface SessionStore {
  now(): number;
  issue(pending: PendingSession): void;
  activate(opts: {
    id: string;
    scope: string;
    payer: string;
    txHash: string;
  }): SessionActivateResult;
  consume(id: string, scope: string): SessionConsumeResult;
  size(): number;
  activeCount(): number;
}

export function createSessionStore(opts: { now?: () => number } = {}): SessionStore {
  const now = opts.now ?? Date.now;
  const pending = new Map<string, PendingSession>();
  const active = new Map<string, PaymentSession>();

  const purge = (at: number) => {
    for (const [id, entry] of pending) {
      if (at >= entry.expiresAtMs) pending.delete(id);
    }
    for (const [id, entry] of active) {
      if (at >= entry.expiresAtMs) active.delete(id);
    }
  };

  return {
    now,

    issue(entry: PendingSession): void {
      purge(now());
      pending.set(entry.id, entry);
    },

    activate({ id, scope, payer, txHash }): SessionActivateResult {
      const at = now();
      const pendingEntry = pending.get(id);
      if (!pendingEntry || at >= pendingEntry.expiresAtMs) {
        pending.delete(id);
        return { ok: false, reason: "challenge_expired" };
      }
      if (pendingEntry.scope !== scope) {
        return { ok: false, reason: "session_scope_mismatch" };
      }
      pending.delete(id);
      const session: PaymentSession = {
        id,
        scope,
        destination: pendingEntry.destination,
        payer,
        amount: pendingEntry.amount,
        txHash,
        createdAtMs: at,
        expiresAtMs: at + pendingEntry.windowSec * 1000,
        maxCalls: pendingEntry.maxCalls,
        callsUsed: 1,
      };
      active.set(id, session);
      return { ok: true, session };
    },

    consume(id, scope): SessionConsumeResult {
      const at = now();
      const session = active.get(id);
      if (!session) return { ok: false, reason: "session_not_found" };
      if (at >= session.expiresAtMs) {
        active.delete(id);
        return { ok: false, reason: "session_expired" };
      }
      if (session.scope !== scope) {
        return { ok: false, reason: "session_scope_mismatch" };
      }
      if (session.maxCalls !== null && session.callsUsed >= session.maxCalls) {
        return { ok: false, reason: "session_exhausted" };
      }
      session.callsUsed += 1;
      return { ok: true, session };
    },

    size(): number {
      purge(now());
      return pending.size + active.size;
    },

    activeCount(): number {
      purge(now());
      return active.size;
    },
  };
}

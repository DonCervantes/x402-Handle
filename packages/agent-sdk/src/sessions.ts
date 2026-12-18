import type { X402SessionInfo } from "@flovia/x402-stellar/client";

export type AgentSessionState = X402SessionInfo;

export function isSessionUsable(session: AgentSessionState, nowMs: number): boolean {
  if (session.remainingCalls !== null && session.remainingCalls <= 0) return false;
  const expiresAtMs = Date.parse(session.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return false;
  return expiresAtMs > nowMs;
}

export class AgentSessionCache {
  private readonly sessions = new Map<string, AgentSessionState>();
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  get(key: string): AgentSessionState | undefined {
    const session = this.sessions.get(key);
    if (!session) return undefined;
    if (!isSessionUsable(session, this.now())) {
      this.sessions.delete(key);
      return undefined;
    }
    return session;
  }

  set(key: string, session: X402SessionInfo): void {
    if (!isSessionUsable(session, this.now())) {
      this.sessions.delete(key);
      return;
    }
    this.sessions.set(key, session);
  }

  delete(key: string): void {
    this.sessions.delete(key);
  }

  clear(): void {
    this.sessions.clear();
  }
}

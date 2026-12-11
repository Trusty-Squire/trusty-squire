import { BrokerRefusal } from "../broker/refusal.js";
import type { VaultProviderId, VaultUnlockResult } from "./types.js";

export const DEFAULT_UNLOCK_TTL_MS = 5 * 60_000;

export interface UnlockCoordinatorOptions {
  /** Cached unlock lifetime in ms (default 5 minutes). */
  readonly defaultTtlMs?: number;
  /** Injectable clock for deterministic TTL expiry tests. */
  readonly now?: () => number;
}

export interface UnlockSessionState {
  readonly provider: VaultProviderId;
  /** `undefined` when unlocked under the implicit/omitted account; explicit account name otherwise. */
  readonly account: string | undefined;
  readonly accountScope: "implicit" | "explicit";
  readonly unlockedAt: number;
  readonly expiresAt: number;
  readonly sessionToken?: string;
  readonly verifiedAccount?: string;
}

interface InFlightUnlock {
  readonly controller: AbortController;
  readonly waiters: Set<symbol>;
  readonly promise: Promise<UnlockSessionState>;
}

function normalizeAccountIdentity(account?: string): {
  readonly scope: "implicit" | "explicit";
  readonly account: string | undefined;
  readonly keySegment: string;
} {
  if (account === undefined) {
    return { scope: "implicit", account: undefined, keySegment: "implicit" };
  }
  const trimmed = account.trim();
  if (trimmed.length === 0) {
    return { scope: "implicit", account: undefined, keySegment: "implicit" };
  }
  return { scope: "explicit", account: trimmed, keySegment: `explicit:${trimmed}` };
}

function unlockKey(provider: VaultProviderId, account?: string): string {
  const id = normalizeAccountIdentity(account);
  return JSON.stringify([provider, id.scope, id.keySegment]);
}

/**
 * Coordinates interactive vault unlock prompts per `(provider, account)`:
 * - Coalesces concurrent unlock requests into a single in-flight prompt.
 * - Supports per-caller `AbortSignal` cancellation without cancelling other
 *   coalesced callers; aborts the underlying prompt once the last waiter cancels.
 * - Caches unlocked state with strict TTL expiry.
 * - Never falls back across providers or accounts on denial/error.
 */
export class UnlockCoordinator {
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, UnlockSessionState>();
  private readonly inFlight = new Map<string, InFlightUnlock>();

  constructor(options: UnlockCoordinatorOptions = {}) {
    this.defaultTtlMs = Math.max(1, options.defaultTtlMs ?? DEFAULT_UNLOCK_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  getCachedState(provider: VaultProviderId, account?: string): UnlockSessionState | null {
    const key = unlockKey(provider, account);
    const entry = this.cache.get(key);
    if (entry === undefined) return null;
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry;
  }

  isUnlocked(provider: VaultProviderId, account?: string): boolean {
    return this.getCachedState(provider, account) !== null;
  }

  getSessionToken(provider: VaultProviderId, account?: string): string | undefined {
    return this.getCachedState(provider, account)?.sessionToken;
  }

  invalidate(provider: VaultProviderId, account?: string): void {
    const key = unlockKey(provider, account);
    this.cache.delete(key);
    const flight = this.inFlight.get(key);
    if (flight !== undefined) {
      this.inFlight.delete(key);
      flight.controller.abort(
        new BrokerRefusal("vault_unlock_cancelled", `Vault unlock invalidated for ${provider}`),
      );
    }
  }

  clear(): void {
    this.cache.clear();
    for (const [key, flight] of this.inFlight.entries()) {
      this.inFlight.delete(key);
      flight.controller.abort(
        new BrokerRefusal("vault_unlock_cancelled", "Vault unlock coordinator cleared"),
      );
    }
  }

  /**
   * Ensure `(provider, account)` is unlocked, coalescing concurrent callers
   * onto one in-flight unlock invocation and honoring each caller's AbortSignal.
   */
  async ensureUnlocked(
    provider: VaultProviderId,
    account: string | undefined,
    performUnlock: (signal: AbortSignal) => Promise<VaultUnlockResult>,
    options: { readonly signal?: AbortSignal; readonly ttlMs?: number } = {},
  ): Promise<UnlockSessionState> {
    const identity = normalizeAccountIdentity(account);
    const key = unlockKey(provider, identity.account);

    const cached = this.getCachedState(provider, identity.account);
    if (cached !== null) {
      return cached;
    }

    if (options.signal?.aborted) {
      throw new BrokerRefusal(
        "vault_unlock_cancelled",
        `Vault unlock cancelled before starting for ${provider}`,
      );
    }

    let flight = this.inFlight.get(key);
    if (flight === undefined) {
      const controller = new AbortController();
      const waiters = new Set<symbol>();
      const ttlMs = Math.max(1, options.ttlMs ?? this.defaultTtlMs);

      const promise = (async (): Promise<UnlockSessionState> => {
        try {
          const result = await performUnlock(controller.signal);
          if (controller.signal.aborted) {
            throw new BrokerRefusal(
              "vault_unlock_cancelled",
              `Vault unlock cancelled for ${provider}`,
            );
          }
          const unlockedAt = this.now();
          const expiresAt =
            result.expiresAt !== undefined ? result.expiresAt : unlockedAt + ttlMs;
          const state: UnlockSessionState = {
            provider,
            account: identity.account,
            accountScope: identity.scope,
            unlockedAt,
            expiresAt,
            ...(result.sessionToken !== undefined ? { sessionToken: result.sessionToken } : {}),
            ...(result.verifiedAccount !== undefined
              ? { verifiedAccount: result.verifiedAccount }
              : {}),
          };
          if (expiresAt > unlockedAt) {
            this.cache.set(key, state);
          }
          return state;
        } finally {
          if (this.inFlight.get(key)?.controller === controller) {
            this.inFlight.delete(key);
          }
        }
      })();

      // Prevent unhandled rejections if every waiter aborts before the underlying prompt settles.
      void promise.catch(() => undefined);

      flight = { controller, waiters, promise };
      this.inFlight.set(key, flight);
    }

    const waiterId = Symbol("unlock-waiter");
    flight.waiters.add(waiterId);

    const callerSignal = options.signal;
    const activeFlight = flight;

    return await new Promise<UnlockSessionState>((resolve, reject) => {
      let settled = false;

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        activeFlight.waiters.delete(waiterId);
        if (activeFlight.waiters.size === 0) {
          if (this.inFlight.get(key) === activeFlight) {
            this.inFlight.delete(key);
          }
          if (!activeFlight.controller.signal.aborted) {
            activeFlight.controller.abort(
              new BrokerRefusal("vault_unlock_cancelled", `Vault unlock cancelled for ${provider}`),
            );
          }
        }
        const reason = callerSignal?.reason;
        reject(
          reason instanceof BrokerRefusal
            ? reason
            : new BrokerRefusal("vault_unlock_cancelled", `Vault unlock cancelled for ${provider}`),
        );
      };

      if (callerSignal?.aborted) {
        onAbort();
        return;
      }

      callerSignal?.addEventListener("abort", onAbort, { once: true });

      activeFlight.promise.then(
        (state) => {
          if (settled) return;
          settled = true;
          callerSignal?.removeEventListener("abort", onAbort);
          activeFlight.waiters.delete(waiterId);
          resolve(state);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          callerSignal?.removeEventListener("abort", onAbort);
          activeFlight.waiters.delete(waiterId);
          reject(err);
        },
      );
    });
  }
}

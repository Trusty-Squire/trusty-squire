// Cancellation boundary for broker-owned ceremony writes.
//
// When a sign-in ceremony expires or shuts down while a slow agent-config or
// session write is still open, the broker aborts this ceremony's write signal
// before publishing the terminal outcome. Both AsyncLocalStorage (propagated
// automatically across async wrappers) and a session WeakMap carry that signal
// down to config commit time so a delayed write from an expired ceremony is
// rejected instead of overwriting a newer sign-in's account binding.

import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionData } from "../session.js";

const ceremonyWriteSignalStorage = new AsyncLocalStorage<AbortSignal>();
const sessionWriteSignals = new WeakMap<SessionData, AbortSignal>();

export function runWithCeremonyWriteSignal<T>(signal: AbortSignal, fn: () => T): T {
  return ceremonyWriteSignalStorage.run(signal, fn);
}

export function currentCeremonyWriteSignal(): AbortSignal | undefined {
  return ceremonyWriteSignalStorage.getStore();
}

export function bindSessionWriteSignal(session: SessionData, signal: AbortSignal): void {
  sessionWriteSignals.set(session, signal);
}

export function getSessionWriteSignal(session: SessionData): AbortSignal | undefined {
  return sessionWriteSignals.get(session);
}

export function throwIfWriteAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof Error) throw reason;
  const err = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "Ceremony write aborted",
  );
  err.name = "AbortError";
  throw err;
}

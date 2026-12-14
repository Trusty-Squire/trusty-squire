import type { CredentialStore } from "@trusty-squire/vault";
import { PrismaCredentialStore } from "./prisma-credential-store.js";

// Per-store, per-account promise queue coordinating all non-Prisma (in-memory)
// credential mutations — unified Edit, create/upsert, delete, restore, field
// updates, and approved agent mutations — so label uniqueness, metadata CAS,
// secret writes, and Activity recording commit atomically without interleaving.
// Production Postgres stores enforce this inside database transactions, so this
// helper is a direct pass-through for PrismaCredentialStore.
const locksByStore = new WeakMap<CredentialStore, Map<string, Promise<void>>>();

export async function withInMemoryCredentialLock<T>(
  store: CredentialStore,
  accountId: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (store instanceof PrismaCredentialStore) {
    return await fn();
  }
  let byAccount = locksByStore.get(store);
  if (byAccount === undefined) {
    byAccount = new Map<string, Promise<void>>();
    locksByStore.set(store, byAccount);
  }
  const prev = byAccount.get(accountId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  byAccount.set(accountId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (byAccount.get(accountId) === tail) {
      byAccount.delete(accountId);
    }
  }
}

import type { RecordRow } from "./playbook-store.js";
import { createRequire } from "node:module";

export interface RegistryPrismaClient {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $transaction<T>(fn: (tx: RegistryPrismaTransaction) => Promise<T>): Promise<T>;
  $queryRawUnsafe<T = unknown>(query: string, ...args: unknown[]): Promise<T>;
  playbookRecord: {
    findMany(args: object): Promise<RecordRow[]>;
    findUnique(args: object): Promise<RecordRow | null>;
    findFirst(args: object): Promise<RecordRow | null>;
    count(args: object): Promise<number>;
    create(args: { data: RecordRow }): Promise<RecordRow>;
    updateMany(args: object): Promise<unknown>;
  };
  playbookOutcomeRecord: { createMany(args: object): Promise<{ count: number }> };
}

export type RegistryPrismaTransaction = Omit<
  RegistryPrismaClient,
  "$connect" | "$disconnect" | "$transaction"
>;

export function createRegistryPrismaClient(): RegistryPrismaClient {
  const req = createRequire(import.meta.url);
  type Ctor = new () => RegistryPrismaClient;
  const mod = req("../node_modules/.prisma/registry-client/index.js") as {
    PrismaClient: Ctor;
  };
  return new mod.PrismaClient();
}

// Playbook registry server bootstrap. Defaults to an in-memory store for
// dev and tests — production wires a Prisma-backed store at boot.

import Fastify from "fastify";
import { generateKeyPairSync } from "node:crypto";
import { registerPlaybooks } from "./routes/playbooks.js";
import { InMemoryPlaybookStore, type PlaybookStore } from "./playbook-store.js";
import { ManifestSigner } from "./signer.js";

export interface BuildServerOpts {
  playbookStore?: PlaybookStore;
  apiBase?: string;
  signer?: ManifestSigner;
}

export async function buildServer(opts: BuildServerOpts = {}): Promise<ReturnType<typeof Fastify>> {
  // Silence the request log under vitest — it floods test output and
  // assertions are on the response, not the log line.
  const logger =
    process.env.VITEST === "true" || process.env.NODE_ENV === "test"
      ? false
      : { level: process.env.LOG_LEVEL ?? "info" };
  const fastify = Fastify({ logger });

  // Resolution order:
  //   1. Explicit opts.signer (tests inject one)
  //   2. ADAPTER_SIGNING_PRIVATE_KEY env (production — base64url PKCS8)
  //   3. Ephemeral key (dev only — restart invalidates previous signatures,
  //      surfaces as `signed_by: "registry-dev"`).
  let signer: ManifestSigner;
  if (opts.signer !== undefined) {
    signer = opts.signer;
  } else if (
    process.env.ADAPTER_SIGNING_PRIVATE_KEY !== undefined &&
    process.env.ADAPTER_SIGNING_PRIVATE_KEY.length > 0
  ) {
    signer = ManifestSigner.fromEnv(process.env, "registry");
  } else {
    const { privateKey } = generateKeyPairSync("ed25519");
    signer = ManifestSigner.fromKeyObject(privateKey, "registry-dev");
  }

  await fastify.register(registerPlaybooks, {
    store: opts.playbookStore ?? new InMemoryPlaybookStore(),
    signer,
    apiBase: opts.apiBase ?? process.env.TRUSTY_SQUIRE_API_BASE ?? "https://trusty-squire-api.fly.dev",
  });

  fastify.get("/health", async () => ({ ok: true }));

  return fastify;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.REGISTRY_API_PORT ?? 3001);
  let serverOpts: BuildServerOpts = {};
  if (
    process.env.REGISTRY_DATABASE_URL !== undefined &&
    process.env.REGISTRY_DATABASE_URL.length > 0
  ) {
    const { PrismaPlaybookStore } = await import("./prisma-playbook-store.js");
    serverOpts = {
      playbookStore: await PrismaPlaybookStore.fromEnv(),
    };
  }
  const server = await buildServer(serverOpts);
  await server.listen({ port, host: "0.0.0.0" });
  server.log.info({ port }, "registry listening");
}

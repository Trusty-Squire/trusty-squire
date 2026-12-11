// Vouchflow signing device management — web session only.
//
//   POST   /v1/vouchflow/devices     — claim this browser's enrolled signing device
//   GET    /v1/vouchflow/devices     — list claimed devices (sha256 id + 6-char suffix; raw token omitted)
//   DELETE /v1/vouchflow/devices/:id — remove a claimed device (refuses 409 on last device)
//
// This is the one place the account→device link is managed, and it is
// deliberately web-session-only: the ceremonies themselves are sessionless, so
// bindings are only added or removed where a web session proved who the human is.

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ApiDeps } from "../services/deps.js";
import { hashVouchflowDeviceToken } from "../services/vouchflow-device-store.js";

// Length bounds only. The device token is an opaque Vouchflow value whose
// alphabet this repo has never observed, and a charset guess that is wrong
// rejects every claim — which silently refuses every approval that browser
// would have signed.
const registerBody = z
  .object({
    device_token: z.string().min(8).max(256),
    auto: z.boolean().optional(),
  })
  .strict();
const SHA256_HEX = /^[a-f0-9]{64}$/;

export const registerVouchflowDeviceRoutes: FastifyPluginAsync<{
  deps: ApiDeps;
  requireWeb: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
}> = async (fastify, opts) => {
  fastify.post("/v1/vouchflow/devices", { preHandler: opts.requireWeb }, async (req, reply) => {
    const parsed = registerBody.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const now = opts.deps.now?.() ?? new Date();
    if (parsed.data.auto === true) {
      const outcome = await opts.deps.vouchflowDeviceStore.registerAutoClaim(
        req.auth!.account_id,
        parsed.data.device_token,
        now,
      );
      if (outcome === "requires_explicit_enrollment") {
        return reply.code(409).send({ error: "device_enrollment_required" });
      }
      return reply.code(204).send();
    }
    await opts.deps.vouchflowDeviceStore.register(
      req.auth!.account_id,
      parsed.data.device_token,
      now,
    );
    return reply.code(204).send();
  });

  fastify.get("/v1/vouchflow/devices", { preHandler: opts.requireWeb }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "web") return;
    const records = await opts.deps.vouchflowDeviceStore.listRecordsByAccount(auth.account_id);
    return reply.code(200).send(
      records.map((record) => ({
        id: hashVouchflowDeviceToken(record.device_token),
        token_suffix: record.device_token.slice(-6),
        first_seen_at: record.first_seen_at.toISOString(),
        last_seen_at: record.last_seen_at.toISOString(),
      })),
    );
  });

  fastify.delete<{ Params: { id: string } }>(
    "/v1/vouchflow/devices/:id",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const deviceId = req.params.id;
      if (!SHA256_HEX.test(deviceId)) {
        return reply.code(404).send({ error: "device_not_found" });
      }
      const now = opts.deps.now?.() ?? new Date();
      const outcome = await opts.deps.vouchflowDeviceStore.removeIfNotLast(
        auth.account_id,
        deviceId,
        now,
      );
      if (outcome === "not_found") {
        return reply.code(404).send({ error: "device_not_found" });
      }
      if (outcome === "last_device") {
        return reply.code(409).send({ error: "cannot_remove_last_vouchflow_device" });
      }
      return reply.code(204).send();
    },
  );
};

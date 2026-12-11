import type { FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  CREDENTIAL_FETCH_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";

const DEFAULT_AUDIENCE = "vault-test-customer";
const DEFAULT_DEVICE_TOKEN = "dev_test_console_device";

export interface FetchApprovalTestSigner {
  vouchVerifier: VouchMandateVerifier;
  audience: string;
  revealViaFetchApproval(
    server: FastifyInstance,
    cookie: string,
    reference: string,
  ): Promise<Record<string, string>>;
}

/**
 * Reusable test signer for the live Vouchflow fetch-approval ceremony.
 * Claims a device for the session cookie's account (idempotent), creates a
 * fetch approval, signs its ceremony payload, approves it, and consumes the
 * single-use reveal response.
 */
export async function createFetchApprovalTestSigner(
  audience = DEFAULT_AUDIENCE,
): Promise<FetchApprovalTestSigner> {
  process.env.VOUCHFLOW_CUSTOMER_ID = audience;
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "vault-test-key";
  const vouchVerifier = createVouchMandateVerifier(
    async () => Response.json({ keys: [publicJwk] }),
    "https://vouchflow.test",
  );

  let counter = 0;

  return {
    vouchVerifier,
    audience,
    async revealViaFetchApproval(server, cookie, reference) {
      const deviceToken = `${DEFAULT_DEVICE_TOKEN}_${++counter}`;
      const reg = await server.inject({
        method: "POST",
        url: "/v1/vouchflow/devices",
        headers: { cookie, "content-type": "application/json" },
        payload: { device_token: deviceToken },
      });
      if (reg.statusCode !== 204) {
        throw new Error(`device registration failed (${reg.statusCode}): ${reg.body}`);
      }

      const created = await server.inject({
        method: "POST",
        url: "/v1/vault/fetch-approvals",
        headers: { cookie, "content-type": "application/json" },
        payload: { reference },
      });
      if (created.statusCode !== 200 && created.statusCode !== 201) {
        throw new Error(`create fetch approval failed (${created.statusCode}): ${created.body}`);
      }
      const approvalId = (created.json() as { approval_id: string }).approval_id;

      const ceremonyRes = await server.inject({
        method: "GET",
        url: `/v1/vault/fetch-approvals/${encodeURIComponent(approvalId)}/ceremony`,
        headers: { cookie },
      });
      if (ceremonyRes.statusCode !== 200) {
        throw new Error(`ceremony fetch failed (${ceremonyRes.statusCode}): ${ceremonyRes.body}`);
      }
      const { payload_sha256 } = ceremonyRes.json() as { payload_sha256: string };

      const jws = await new SignJWT({
        context: CREDENTIAL_FETCH_VOUCH_CONTEXT,
        payload_sha256,
        confidence: "low",
        mandate_id: `mandate_${approvalId}`,
        device_token: deviceToken,
        signing_device_id: `sdev_${counter}`,
      })
        .setProtectedHeader({ alg: "ES256", kid: "vault-test-key" })
        .setIssuer("https://vouchflow.dev")
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(privateKey);

      const approveRes = await server.inject({
        method: "POST",
        url: `/v1/vault/fetch-approvals/${encodeURIComponent(approvalId)}/approve`,
        headers: { "content-type": "application/json" },
        payload: { jws },
      });
      if (approveRes.statusCode !== 200) {
        throw new Error(`approve failed (${approveRes.statusCode}): ${approveRes.body}`);
      }

      const consumed = await server.inject({
        method: "GET",
        url: `/v1/vault/fetch-approvals/${encodeURIComponent(approvalId)}`,
        headers: { cookie },
      });
      if (consumed.statusCode !== 200) {
        throw new Error(`consume failed (${consumed.statusCode}): ${consumed.body}`);
      }
      return (consumed.json() as { fields: Record<string, string> }).fields;
    },
  };
}

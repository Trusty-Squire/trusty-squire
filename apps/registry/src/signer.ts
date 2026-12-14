// Ed25519 signer for playbooks. Signs canonical JSON bytes; the published
// `signature` field is base64url-encoded.
//
// Key material lives in env vars as base64url-encoded PKCS8 DER, matching what
// `crypto.generateKeyPairSync('ed25519')` produces via
// `.export({ format: 'der', type: 'pkcs8' })`.
//
// The env var name is `ADAPTER_SIGNING_PRIVATE_KEY` (and the class keeps the
// historical `ManifestSigner` name) to avoid a fly-secrets rename.

import { Buffer } from "node:buffer";
import { createPrivateKey, sign as nodeSign, type KeyObject } from "node:crypto";
import canonicalize from "canonicalize";

export class SignerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignerConfigError";
  }
}

export interface SignedManifestEnvelope {
  signature: string;
  signed_at: string;
  signed_by: string;
}

export class ManifestSigner {
  constructor(private readonly privateKey: KeyObject, public readonly signedBy: string) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env, signedBy = "trusty-squire-core"): ManifestSigner {
    const raw = env.ADAPTER_SIGNING_PRIVATE_KEY;
    if (raw === undefined || raw.length === 0) {
      throw new SignerConfigError(
        "ADAPTER_SIGNING_PRIVATE_KEY is not set. " +
          "Generate a key with the snippet in .env.example.",
      );
    }
    const der = Buffer.from(raw, "base64url");
    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    } catch (err) {
      throw new SignerConfigError(
        `ADAPTER_SIGNING_PRIVATE_KEY is not a valid Ed25519 PKCS8 key: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return new ManifestSigner(privateKey, signedBy);
  }

  // Direct constructor for tests.
  static fromKeyObject(privateKey: KeyObject, signedBy = "test"): ManifestSigner {
    return new ManifestSigner(privateKey, signedBy);
  }

  signPayload(payload: object): SignedManifestEnvelope {
    const bytes = canonicalBytes(payload);
    const sig = nodeSign(null, bytes, this.privateKey);
    return {
      signature: Buffer.from(sig).toString("base64url"),
      signed_at: new Date().toISOString(),
      signed_by: this.signedBy,
    };
  }
}

function canonicalBytes(payload: object): Buffer {
  const json = canonicalize(payload);
  if (typeof json !== "string") {
    throw new SignerConfigError("payload could not be canonicalized");
  }
  return Buffer.from(json, "utf8");
}

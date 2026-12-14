"use client";

import { decryptCard, type E2EBlob } from "@trusty-squire/vault/e2e";
import { apiGet } from "../lib/api";
import { cardUnlockError } from "../lib/error-text";
import { approvalErrorMessage } from "../lib/pairing";
import { getVouchflow } from "../lib/vouchflow";
import { type CardMeta } from "../lib/wallet";

// The stored blob shape (CardEntry writes it): the E2E ciphertext plus the
// PRF salt the passkey ceremony needs to re-derive the decryption key.
interface StoredCard extends E2EBlob {
  prf_salt: string;
}

// What the detail view shows after the passkey ceremony. THE CVV IS NEVER
// HERE: it exists only inside the sealed blob (the server can't read it and
// never returns it as a field), and this view drops it at decrypt time —
// no masked-with-reveal, simply never rendered, owner included.
export interface RevealedCard {
  pan: string;
  name: string;
  expiry: string;
  billing: string;
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// "4242424242424242" → "4242 4242 4242 4242" for the revealed line.
function groupPan(pan: string): string {
  const digits = pan.replace(/\D/g, "");
  return (digits.match(/.{1,4}/g) ?? [digits]).join(" ");
}

function billingLine(billing: unknown): string {
  if (typeof billing !== "object" || billing === null) return "";
  const b = billing as Record<string, unknown>;
  return ["line1", "line2", "city", "state", "postal_code", "country"]
    .map((key) => asString(b[key]).trim())
    .filter((part) => part.length > 0)
    .join(", ");
}

export async function unlockCard(cardId: string): Promise<RevealedCard> {
  let key: Uint8Array | undefined;
  try {
    const { blob } = await apiGet<{ blob: string }>(`/v1/vault/e2e/${cardId}`);
    const stored = JSON.parse(blob) as StoredCard;
    try {
      const sign = await getVouchflow().signPayload({
        context: "vault_card_reveal",
        payload: { card_id: cardId },
        minConfidence: "low",
        prfSalt: fromBase64(stored.prf_salt),
      });
      key = sign.prfResult;
    } catch (err) {
      if (err instanceof Error && (
        err.name === "NotAllowedError" || ("code" in err && err.code === "biometric_cancelled")
      )) {
        throw new Error("Passkey verification was cancelled. Your card is still hidden.");
      }
      throw new Error(approvalErrorMessage(err, "Couldn't verify your passkey."));
    }
    if (key === undefined) {
      throw new Error("This passkey couldn't unlock your card (PRF unavailable).");
    }
    let decrypted: Record<string, unknown>;
    try {
      decrypted = await decryptCard(key, stored);
    } catch (decryptFailure) {
      throw new Error(cardUnlockError(decryptFailure));
    }
    // Deliberate: cvv is discarded here and never enters component state
    // or the DOM. Everything else is shown.
    return {
      pan: groupPan(asString(decrypted.pan)),
      name: asString(decrypted.name),
      expiry:
        asString(decrypted.exp_month) !== ""
          ? `${asString(decrypted.exp_month)} / ${asString(decrypted.exp_year)}`
          : "",
      billing: billingLine(decrypted.billing),
    };
  } finally {
    key?.fill(0);
  }
}

export function CardDetails({
  card,
  revealed,
  onHide,
}: {
  card: CardMeta;
  revealed: RevealedCard;
  onHide: () => void;
}) {
  const added = new Date(card.createdAt).toLocaleDateString();

  return (
    <div className="card-details">
      <div className="meta">
        <span>added {added}</span>
      </div>
      <div className="secret">
        <span className="vals">
          <span className="val-line">
            <span className="field-name">number</span>
            <span className="val">{revealed.pan}</span>
          </span>
          {revealed.name !== "" && (
            <span className="val-line">
              <span className="field-name">name</span>
              <span className="val">{revealed.name}</span>
            </span>
          )}
          {revealed.expiry !== "" && (
            <span className="val-line">
              <span className="field-name">expires</span>
              <span className="val">{revealed.expiry}</span>
            </span>
          )}
          {revealed.billing !== "" && (
            <span className="val-line">
              <span className="field-name">billing</span>
              <span className="val">{revealed.billing}</span>
            </span>
          )}
          {/* No CVV line, ever — see RevealedCard. */}
        </span>
        <button type="button" className="linkbtn" onClick={onHide}>
          Hide
        </button>
      </div>
    </div>
  );
}

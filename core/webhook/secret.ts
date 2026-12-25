/** Endpoint secrets and Standard Webhooks signatures (ADR-007, "Webhook signing"). */

/** What the receiver holds: `whsec_` and the base64 of the HMAC key. */
export type SigningSecret = string & { readonly __brand: "SigningSecret" };
/** The same, encrypted. The only form that is stored. */
export type SealedSecret = string & { readonly __brand: "SealedSecret" };

/** Bound into the ciphertext, so a sealed secret copied to another row does not open. */
export type SecretOwner = { endpointId: string; projectId: string };

export interface WebhookSecretBox {
  /** What every secret sealed with the active key starts with. */
  readonly activePrefix: string;
  seal(secret: SigningSecret, owner: SecretOwner): Promise<SealedSecret>;
  /** Null when the key is not in the ring, or the ciphertext is damaged or belongs to another owner. */
  open(sealed: SealedSecret, owner: SecretOwner): Promise<SigningSecret | null>;
}

const PREFIX = "whsec_";
const SECRET_BYTES = 32;

export function newSigningSecret(): SigningSecret {
  return `${PREFIX}${toBase64(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))}` as SigningSecret;
}

export type SignedMessage = { id: string; timestampSeconds: number; body: string };

/** The three Standard Webhooks headers, with one signature for each secret. */
export async function signatureHeaders(message: SignedMessage, secrets: readonly SigningSecret[]): Promise<Record<string, string>> {
  const input = new TextEncoder().encode(`${message.id}.${message.timestampSeconds}.${message.body}`);
  const signatures = await Promise.all(secrets.map(async (secret) => {
    const keyBytes = Uint8Array.from(atob(secret.slice(PREFIX.length)), (char) => char.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return `v1,${toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, input)))}`;
  }));
  return {
    "webhook-id": message.id,
    "webhook-timestamp": String(message.timestampSeconds),
    "webhook-signature": signatures.join(" "),
  };
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

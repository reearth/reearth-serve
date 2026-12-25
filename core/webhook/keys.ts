/** `WEBHOOK_SECRET_KEYS`: the keys that encrypt endpoint secrets. The same JSON shape as `DELIVERY_TOKEN_KEYS`. */

export type WebhookKeyId = string & { readonly __brand: "WebhookKeyId" };
export type WebhookKey = { kid: WebhookKeyId; key: Uint8Array<ArrayBuffer> };
/** `inactive` still opens what it sealed, until housekeeping has sealed everything with `active`. */
export type WebhookKeyRing = { active: WebhookKey; inactive: WebhookKey | null };

const KEY_BYTES = 32;
const MAX_KEYS = 2;
const SHAPE = 'expected {"active":"<kid>","keys":{"<kid>":"<base64 of 32 bytes>"}}';

/** The errors name no key ID and no key: they are logged. */
export function parseWebhookSecretKeys(raw: string): WebhookKeyRing {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw keysError("not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) throw keysError(SHAPE);
  const { active, keys } = parsed as Record<string, unknown>;
  if (typeof active !== "string" || typeof keys !== "object" || keys === null || Array.isArray(keys)) throw keysError(SHAPE);
  const entries = Object.entries(keys);
  if (entries.length > MAX_KEYS) throw keysError(`lists ${entries.length} keys; at most ${MAX_KEYS} are allowed`);
  const ring = entries.map(([kid, key], i) => webhookKey(kid, key, `key ${i + 1} of ${entries.length}`));
  const activeKey = ring.find((key) => key.kid === active);
  if (!activeKey) throw keysError("the active key is not listed");
  return { active: activeKey, inactive: ring.find((key) => key !== activeKey) ?? null };
}

function webhookKey(kid: string, encoded: unknown, which: string): WebhookKey {
  if (kid === "") throw keysError("a key id is empty");
  if (typeof encoded !== "string") throw keysError(`${which} is not a base64 string`);
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw keysError(`${which} is not valid base64`);
  }
  if (binary.length !== KEY_BYTES) throw keysError(`${which} is ${binary.length} bytes, not ${KEY_BYTES}`);
  return { kid: kid as WebhookKeyId, key: Uint8Array.from(binary, (char) => char.charCodeAt(0)) };
}

function keysError(detail: string): Error {
  return new Error(`WEBHOOK_SECRET_KEYS: ${detail}`);
}

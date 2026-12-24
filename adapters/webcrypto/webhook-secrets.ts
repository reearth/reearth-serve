import { bytesToBase64Url, decodeCanonicalBase64Url } from "../../core/access/token";
import type { WebhookKey, WebhookKeyRing } from "../../core/webhook/keys";
import type { SealedSecret, SecretOwner, SigningSecret, WebhookSecretBox } from "../../core/webhook/secret";

const IV_BYTES = 12;
const LABEL = "serve-webhook-secret-v1";

/** AES-256-GCM. A sealed secret is `{key ID}.{IV}.{ciphertext}`, each in base64url. */
export class WebCryptoWebhookSecretBox implements WebhookSecretBox {
  readonly activePrefix: string;
  private readonly activeKey: Promise<CryptoKey>;
  private readonly keys: ReadonlyMap<string, Promise<CryptoKey>>;

  constructor(ring: WebhookKeyRing) {
    this.activePrefix = prefixOf(ring.active);
    this.activeKey = importKey(ring.active);
    const keys = new Map([[this.activePrefix, this.activeKey]]);
    if (ring.inactive) keys.set(prefixOf(ring.inactive), importKey(ring.inactive));
    this.keys = keys;
  }

  async seal(secret: SigningSecret, owner: SecretOwner): Promise<SealedSecret> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt(algorithm(iv, owner), await this.activeKey, new TextEncoder().encode(secret));
    return `${this.activePrefix}${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}` as SealedSecret;
  }

  async open(sealed: SealedSecret, owner: SecretOwner): Promise<SigningSecret | null> {
    const [kid, encodedIv, encodedCiphertext, ...rest] = sealed.split(".");
    const key = this.keys.get(`${kid}.`);
    const iv = decodeCanonicalBase64Url(encodedIv ?? "");
    const ciphertext = decodeCanonicalBase64Url(encodedCiphertext ?? "");
    if (!key || iv?.length !== IV_BYTES || !ciphertext || rest.length > 0) return null;
    try {
      const plain = await crypto.subtle.decrypt(algorithm(iv, owner), await key, ciphertext);
      return new TextDecoder().decode(plain) as SigningSecret;
    } catch {
      return null;
    }
  }
}

function prefixOf(key: WebhookKey): string {
  return `${bytesToBase64Url(new TextEncoder().encode(key.kid))}.`;
}

function algorithm(iv: Uint8Array<ArrayBuffer>, owner: SecretOwner) {
  const additionalData = new TextEncoder().encode(JSON.stringify([LABEL, owner.projectId, owner.endpointId]));
  return { name: "AES-GCM", iv, additionalData };
}

function importKey({ key }: WebhookKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

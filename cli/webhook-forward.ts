import { newSigningSecret, signatureHeaders, type SigningSecret } from "../core/webhook/secret";
import type { EventPayload } from "../core/event/model";

export const LOCAL_SECRET_ENV = "REEARTH_SERVE_WEBHOOK_SECRET";
const TIMEOUT_MS = 15_000;

/** A receiver on this machine, and the secret it checks signatures with. */
export type Receiver = { url: string; secret: SigningSecret };

/** The secret comes from the environment, since a command line is visible to other users. Otherwise one is made. */
export function localReceiver(url: string, secret = process.env[LOCAL_SECRET_ENV]): Receiver {
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new Error("--forward-to takes an http or https URL");
  return { url, secret: secret ? parseSecret(secret) : newSigningSecret() };
}

function parseSecret(text: string): SigningSecret {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(text)?.[1];
  const bytes = encoded === undefined ? 0 : Buffer.from(encoded, "base64").length;
  if (bytes < 24 || bytes > 64) throw new Error(`${LOCAL_SECRET_ENV} must be whsec_ and the base64 of 24 to 64 bytes`);
  return text as SigningSecret;
}

export type Forwarded = { ok: boolean; result: string; durationMs: number };

/** One request as Serve would send it. It is not repeated. */
export async function forward({ url, secret }: Receiver, payload: EventPayload): Promise<Forwarded> {
  const body = JSON.stringify(payload);
  const startedAt = Date.now();
  const headers = await signatureHeaders({ id: `local_${payload.id}`, timestampSeconds: Math.floor(startedAt / 1000), body }, [secret]);
  const ended = (ok: boolean, result: string): Forwarded => ({ ok, result, durationMs: Date.now() - startedAt });
  try {
    const res = await fetch(url, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body,
      redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    return ended(res.ok, String(res.status));
  } catch (e) {
    return ended(false, e instanceof Error && e.name === "TimeoutError" ? "timeout" : "no answer");
  }
}

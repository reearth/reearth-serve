import { REQUEST_TIMEOUT_MS } from "../../core/webhook/model";
import type { WebhookTarget } from "../../core/webhook/target";
import {
  MAX_RESPONSE_BYTES, resolvePublic, REQUEST_HEADERS,
  type AddressResolver, type AttemptOutcome, type LookupError, type WebhookRequest, type WebhookTransport,
} from "../../core/webhook/transport";

/**
 * Sends with the Workers `fetch`, which resolves the host again by itself. It
 * cannot be told which address to use, and does not say which one it used. So
 * a DNS answer that changes after the check, or that differs by location, gets
 * past `resolvePublic`. What is left then is the platform's own refusal:
 * 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 255.255.255.255, ::1,
 * fc00::/7, fe80::/10 and internal Cloudflare ranges
 * (https://developers.cloudflare.com/workers/runtime-apis/fetch/, read
 * 2026-12-24). That list does not mention carrier-grade NAT, multicast or
 * IPv4-mapped IPv6. The Node transport has no such gap: it connects to the
 * address it checked.
 */
export class CloudflareWebhookTransport implements WebhookTransport {
  constructor(
    private readonly resolver: AddressResolver,
    private readonly allowedInternalHosts: ReadonlySet<string>,
  ) {}

  async checkAddress(target: WebhookTarget): Promise<LookupError | null> {
    const resolution = await this.resolve(target, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    return "error" in resolution ? resolution.error : null;
  }

  async send(target: WebhookTarget, { headers, body }: WebhookRequest): Promise<AttemptOutcome> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const resolution = await this.resolve(target, signal);
    if ("error" in resolution) return resolution;
    try {
      const res = await fetch(target.url, {
        method: "POST", headers: { ...headers, ...REQUEST_HEADERS }, body, redirect: "manual", signal,
      });
      await discard(res.body);
      return { status: res.status, retryAfter: res.headers.get("retry-after") };
    } catch {
      return { error: signal.aborted ? "timeout" : "connection" };
    }
  }

  private resolve(target: WebhookTarget, signal: AbortSignal) {
    return resolvePublic(this.resolver, this.allowedInternalHosts, target.hostname, signal);
  }
}

async function discard(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  for (let read = 0; read < MAX_RESPONSE_BYTES;) {
    const { done, value } = await reader.read();
    if (done) return;
    read += value.byteLength;
  }
  await reader.cancel();
}

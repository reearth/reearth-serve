import { isPublicAddress } from "./address";
import type { DeliveryError } from "./model";
import type { WebhookTarget } from "./target";

export type AttemptError = Extract<DeliveryError, "timeout" | "dns" | "refused_address" | "connection" | "tls">;

/** What an attempt may tell the rest of Serve. There is no field for a body, an address or an error text. */
export type AttemptOutcome =
  | { status: number; retryAfter: string | null }
  | { error: AttemptError };

/** Before any request: the lookup failed, or it found no address, or one that is not public. */
export type LookupError = Extract<AttemptError, "dns" | "refused_address">;

export type WebhookRequest = { headers: Record<string, string>; body: string };

export interface WebhookTransport {
  /** Whether the host resolves, and to public addresses only. Null when it does. */
  checkAddress(target: WebhookTarget): Promise<LookupError | null>;
  /**
   * One POST. It checks the address itself, never follows a redirect, ends
   * within `REQUEST_TIMEOUT_MS` including the response body, and never throws.
   */
  send(target: WebhookTarget, request: WebhookRequest): Promise<AttemptOutcome>;
}

/** Sent on every attempt, next to the signature headers. */
export const REQUEST_HEADERS = { "content-type": "application/json", "user-agent": "Serve-Webhooks/1" } as const;

/** Enough for a receiver to finish a short answer. The rest is cancelled, and none of it is kept. */
export const MAX_RESPONSE_BYTES = 16 * 1024;

export interface AddressResolver {
  /** Every A and AAAA address, none if the name does not exist. Throws when either lookup fails, so an unknown address is never taken for none. */
  resolve(hostname: string, signal: AbortSignal): Promise<string[]>;
}

export type Resolution = { addresses: string[] } | { error: LookupError };

/**
 * Resolves a host and refuses it if any address is not public, unless the
 * operator allows the name. A name with no address gets the same answer, or the
 * difference would tell which names exist in the server's private DNS.
 */
export async function resolvePublic(
  resolver: AddressResolver,
  allowedInternalHosts: ReadonlySet<string>,
  hostname: string,
  signal: AbortSignal,
): Promise<Resolution> {
  let addresses: string[];
  try {
    addresses = await untilAborted(resolver.resolve(hostname, signal), signal);
  } catch {
    return { error: "dns" };
  }
  if (addresses.length === 0) return { error: "refused_address" };
  if (!allowedInternalHosts.has(hostname) && !addresses.every(isPublicAddress)) return { error: "refused_address" };
  return { addresses };
}

/** For work that cannot be cancelled itself, such as the system resolver. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

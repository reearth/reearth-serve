import { lookup, Resolver } from "node:dns/promises";
import { Agent, request as httpsRequest } from "node:https";
import { isIPv6, type LookupFunction } from "node:net";
import { REQUEST_TIMEOUT_MS } from "../../core/webhook/model";
import type { WebhookTarget } from "../../core/webhook/target";
import {
  MAX_RESPONSE_BYTES, resolvePublic, REQUEST_HEADERS,
  type AddressResolver, type AttemptOutcome, type LookupError, type WebhookRequest, type WebhookTransport,
} from "../../core/webhook/transport";

/**
 * Asks the DNS servers of the system. Hosts the operator allows go through the
 * system's own lookup instead, so `/etc/hosts` counts for them. That one holds a
 * thread of the few the process shares with file access and crypto, for as long
 * as a name server takes, so a host that a user chose never gets there.
 */
export class SystemAddressResolver implements AddressResolver {
  constructor(private readonly allowedInternalHosts: ReadonlySet<string>) {}

  async resolve(hostname: string, signal: AbortSignal): Promise<string[]> {
    if (this.allowedInternalHosts.has(hostname)) {
      return (await Promise.all([lookupFamily(hostname, 4), lookupFamily(hostname, 6)])).flat();
    }
    const dns = new Resolver();
    const cancel = () => dns.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return (await Promise.all([noneIfAbsent(dns.resolve4(hostname)), noneIfAbsent(dns.resolve6(hostname))])).flat();
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}

const lookupFamily = (hostname: string, family: 4 | 6) =>
  noneIfAbsent(lookup(hostname, { family, all: true }).then((found) => found.map(({ address }) => address)));

/** No such name, or no record of this family. The system's lookup reports both as not found. */
async function noneIfAbsent(answer: Promise<string[]>): Promise<string[]> {
  try {
    return await answer;
  } catch (e) {
    if (["ENOTFOUND", "ENODATA"].includes((e as NodeJS.ErrnoException).code ?? "")) return [];
    throw e;
  }
}

/** Node's own limit is a fraction of a second, too short for a receiver far away that also has an address this server cannot reach. */
const PER_ADDRESS_TIMEOUT_MS = 3_000;

export type NodeWebhookTransportOptions = {
  /** Lets a test reach a server on this machine. Production leaves it out. */
  testServer?: { ca: string; port: number; timeoutMs?: number };
};

/** Sends to the addresses that were checked, with the certificate verified against the host name. */
export class NodeWebhookTransport implements WebhookTransport {
  private readonly timeoutMs: number;

  constructor(
    private readonly resolver: AddressResolver,
    private readonly allowedInternalHosts: ReadonlySet<string>,
    private readonly options: NodeWebhookTransportOptions = {},
  ) {
    this.timeoutMs = options.testServer?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async checkAddress(target: WebhookTarget): Promise<LookupError | null> {
    const resolution = await this.resolve(target, AbortSignal.timeout(this.timeoutMs));
    return "error" in resolution ? resolution.error : null;
  }

  async send(target: WebhookTarget, request: WebhookRequest): Promise<AttemptOutcome> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const resolution = await this.resolve(target, signal);
    if ("error" in resolution) return resolution;
    return this.post(target, request, resolution.addresses, signal);
  }

  private resolve(target: WebhookTarget, signal: AbortSignal) {
    return resolvePublic(this.resolver, this.allowedInternalHosts, target.hostname, signal);
  }

  private post(target: WebhookTarget, { headers, body }: WebhookRequest, addresses: string[], signal: AbortSignal): Promise<AttemptOutcome> {
    return new Promise((resolve) => {
      let handshaking = false;
      const fail = () => resolve({ error: signal.aborted ? "timeout" : handshaking ? "tls" : "connection" });
      const url = new URL(target.url);
      const req = httpsRequest({
        method: "POST",
        hostname: target.hostname,
        servername: target.hostname,
        port: this.options.testServer?.port ?? 443,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, ...REQUEST_HEADERS, "content-length": Buffer.byteLength(body) },
        lookup: pinnedLookup(addresses),
        // An agent of its own: no pooled connection, and no proxy from the environment.
        agent: new Agent({ keepAlive: false, maxCachedSessions: 0, autoSelectFamilyAttemptTimeout: PER_ADDRESS_TIMEOUT_MS }),
        rejectUnauthorized: true,
        ca: this.options.testServer?.ca,
        signal,
      });
      req.on("socket", (socket) => {
        socket.on("connect", () => { handshaking = true; });
        socket.on("secureConnect", () => { handshaking = false; });
      });
      req.on("response", (res) => {
        const done = () => {
          resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] ?? null });
          req.destroy();
        };
        let read = 0;
        res.on("data", (chunk: Buffer) => {
          read += chunk.length;
          if (read >= MAX_RESPONSE_BYTES) done();
        });
        res.on("end", done);
        res.on("error", fail);
      });
      req.on("error", fail);
      req.on("close", fail);
      req.end(body);
    });
  }
}

function pinnedLookup(addresses: string[]): LookupFunction {
  const pinned = addresses.map((address) => ({ address, family: isIPv6(address) ? 6 : 4 }));
  return (_hostname, options, callback) => {
    if (options.all) callback(null, pinned);
    else callback(null, pinned[0].address, pinned[0].family);
  };
}

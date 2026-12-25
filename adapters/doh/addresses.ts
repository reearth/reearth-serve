import type { AddressResolver } from "../../core/webhook/transport";
import { DEFAULT_DOH_RESOLVER_URL } from "./dns";

const RECORD_TYPES = { A: 1, AAAA: 28 } as const;
const NOERROR = 0;
const NXDOMAIN = 3;

type DnsJson = { Status?: unknown; Answer?: { type?: unknown; data?: unknown }[] };

/** A and AAAA lookups over DNS-over-HTTPS, for a runtime with no resolver of its own. */
export class DohAddressResolver implements AddressResolver {
  constructor(private readonly resolverUrl: string = DEFAULT_DOH_RESOLVER_URL) {}

  async resolve(hostname: string, signal: AbortSignal): Promise<string[]> {
    // One after the other: a Worker has six connections, and with two for each name
    // a few names that are slow to look up would hold back every other delivery.
    const v4 = await this.lookup(hostname, "A", signal);
    return [...v4, ...await this.lookup(hostname, "AAAA", signal)];
  }

  private async lookup(hostname: string, record: keyof typeof RECORD_TYPES, signal: AbortSignal): Promise<string[]> {
    const url = new URL(this.resolverUrl);
    url.searchParams.set("name", hostname);
    url.searchParams.set("type", record);
    const res = await fetch(url, { headers: { accept: "application/dns-json" }, redirect: "manual", signal });
    if (!res.ok) throw new Error(`DNS resolver answered ${res.status}`);
    const answer = (await res.json()) as DnsJson;
    if (answer.Status === NXDOMAIN) return [];
    if (answer.Status !== NOERROR) throw new Error(`DNS lookup failed with status ${String(answer.Status)}`);
    return (answer.Answer ?? []).filter(({ type }) => type === RECORD_TYPES[record]).map(({ data }) => String(data));
  }
}

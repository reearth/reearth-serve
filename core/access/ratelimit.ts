/**
 * The limits on password attempts (ADR-013 B7).
 *
 * People choose a shared site password and type it, so these limits, not the
 * password, are what makes guessing impractical. They count in the database and
 * not in the `KeyValue` port, because every attempt has to be counted, also
 * those that arrive together.
 */

import type { LimitRule } from "../limits/port";
import { macHex } from "./cookie";

export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

/** For an IPv4 address, or an IPv6 /64: one connection usually has all of a /64. */
export const ATTEMPTS_PER_CLIENT = 10;

/** For an IPv6 /48, the most that one site is normally given, so that it cannot use up an asset's attempts. */
export const ATTEMPTS_PER_SITE = 50;

/**
 * For an asset, whoever asks. It bounds what many clients can guess together,
 * at 48,000 a day, and whoever uses it up closes the form to everyone without a
 * cookie until the window ends. So it is far above what one client or site may
 * use, and what visitors who mistype need.
 */
export const ATTEMPTS_PER_ASSET = 500;

/** For everyone whose address is not known, together. */
export const ATTEMPTS_WITHOUT_ADDRESS = 100;

/**
 * The requesting client's address, or null when the runtime exposes none.
 *
 * `CF-Connecting-IP` is Cloudflare's, and a visitor cannot set it (the edge
 * overwrites it). `X-Forwarded-For`'s first hop is what the Node runtime
 * offers: the socket address it writes itself, or a reverse proxy's value when
 * `TRUST_PROXY=true` (see `runtime/node/index.ts`).
 */
export function clientIp(request: Request): string | null {
  const cf = request.headers.get("CF-Connecting-IP")?.trim();
  if (cf) return cf;
  const forwarded = request.headers.get("X-Forwarded-For");
  const first = forwarded?.split(",")[0]?.trim();
  return first || null;
}

/**
 * The limits one attempt counts against, narrowest first, so that a client
 * over its own limit takes nothing from its neighbours or the asset. A network
 * is stored as a keyed hash, since a row can stay for a day.
 */
export async function attemptRules(secret: string, assetId: string, ip: string | null): Promise<LimitRule[]> {
  const asset = `password:${assetId}`;
  const networks = await Promise.all(networksOf(ip).map(async ({ name, limit }) => (
    { key: `${asset}:${await macHex(secret, "serve-password-attempt-v1", `${assetId}.${name}`)}`, limit, windowMs: ATTEMPT_WINDOW_MS }
  )));
  return [...networks, { key: asset, limit: ATTEMPTS_PER_ASSET, windowMs: ATTEMPT_WINDOW_MS }];
}

export type Network = { name: string; limit: number };

const UNKNOWN = "unknown";

/** What `networksOf` counts as one client, or null when the address is not known. */
export function clientNetwork(ip: string | null): string | null {
  const { name } = networksOf(ip)[0];
  return name === UNKNOWN ? null : name;
}

/** The client first. Takes an address with or without a port, since some proxies add one. */
export function networksOf(ip: string | null): Network[] {
  const text = (ip ?? "").replace(/^\[([^\]]*)\](?::\d+)?$/, "$1").replace(/%.*$/, "");
  const groups = ipv6Groups(text);
  const mapped = groups?.slice(0, 6).join(":") === "0:0:0:0:0:ffff";
  if (groups && !mapped) {
    return [
      { name: `${groups.slice(0, 4).join(":")}::/64`, limit: ATTEMPTS_PER_CLIENT },
      { name: `${groups.slice(0, 3).join(":")}::/48`, limit: ATTEMPTS_PER_SITE },
    ];
  }
  const ipv4 = groups ? ipv4Of(groups[6], groups[7]) : ipv4In(text);
  return [ipv4 ? { name: ipv4, limit: ATTEMPTS_PER_CLIENT } : { name: UNKNOWN, limit: ATTEMPTS_WITHOUT_ADDRESS }];
}

/** The eight groups in lowercase without leading zeros, or null. */
function ipv6Groups(text: string): string[] | null {
  if (!/^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(text) || !URL.canParse(`http://[${text}]/`)) return null;
  // The URL parser gives every spelling of an address the same one.
  const [head, tail] = new URL(`http://[${text}]/`).hostname.slice(1, -1).split("::");
  const before = head ? head.split(":") : [];
  const after = tail ? tail.split(":") : [];
  return [...before, ...Array<string>(8 - before.length - after.length).fill("0"), ...after];
}

function ipv4Of(high: string, low: string): string {
  return [high, low].flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join(".");
}

function ipv4In(text: string): string | null {
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/.exec(text)?.slice(1).map(Number);
  return octets?.every((octet) => octet <= 255) ? octets.join(".") : null;
}

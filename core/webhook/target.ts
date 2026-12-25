/** Which URLs a webhook may have (ADR-007, "Webhook URLs that point at internal addresses"). */

declare const target: unique symbol;
/** A URL that passed every rule except the address check. Only `parseWebhookUrl` makes one. */
export type WebhookTarget = { readonly url: string; readonly hostname: string; readonly [target]: true };

export const MAX_URL_LENGTH = 2048;
const MAX_HOSTNAME_LENGTH = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Names that never belong to a host on the public internet (RFC 6761, RFC 6762, RFC 7686, RFC 8375 and common private use). */
const PRIVATE_SUFFIXES = [
  "localhost", "local", "internal", "arpa", "onion", "alt", "test", "invalid", "example",
  "localdomain", "lan", "home", "corp", "mail", "intranet", "private",
];

export function parseWebhookUrl(raw: string): WebhookTarget | null {
  if (raw.length > MAX_URL_LENGTH) return null;
  // The URL parser drops tabs, turns `\` into `/`, and forgets an empty user name or fragment.
  const authority = /^https:\/\/([^/?#\\]+)(?:[/?][^#\\]*)?$/i.exec(raw)?.[1];
  if (!authority || authority.includes("@") || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.port !== "" || !isPublicHostname(url.hostname)) return null;
  if (url.href.length > MAX_URL_LENGTH) return null;
  return { url: url.href, hostname: url.hostname } as WebhookTarget;
}

/**
 * The URL parser has already turned every spelling of an IPv4 address (hex,
 * octal, one number, percent-encoded, full-width) into dotted decimal, so a
 * last label that is not a name is enough to refuse them all.
 */
function isPublicHostname(hostname: string): boolean {
  if (hostname.length > MAX_HOSTNAME_LENGTH) return false;
  const labels = hostname.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;
  if (!/^(?:[a-z]+|xn--[a-z0-9-]+)$/.test(labels[labels.length - 1])) return false;
  return !PRIVATE_SUFFIXES.some((suffix) => isUnder(hostname, suffix));
}

function isUnder(hostname: string, parent: string): boolean {
  return hostname === parent || hostname.endsWith(`.${parent}`);
}

export type OwnHostsConfig = {
  baseUrl: string;
  siteHostSuffix: string | undefined;
  siteFallbackOrigin: string | undefined;
  compatApiHost: string | undefined;
  compatObjectsHost: string | undefined;
  compatS3: { host: string } | null;
};

/** Whether a host name is served by this deployment, going by its configuration alone. */
export function ownHosts(config: OwnHostsConfig): (hostname: string) => boolean {
  const exact = [new URL(config.baseUrl).hostname, config.siteFallbackOrigin].flatMap(bareName);
  const withSubdomains = [config.siteHostSuffix, config.compatApiHost, config.compatObjectsHost, config.compatS3?.host].flatMap(bareName);
  return (hostname) => exact.includes(hostname) || withSubdomains.some((parent) => isUnder(hostname, parent));
}

/** A setting may be a host, a host with a port, an origin, or a suffix with a leading dot. */
function bareName(setting: string | undefined): string[] {
  const name = setting?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:].*$/, "").replace(/^\.+|\.+$/g, "");
  return name ? [name] : [];
}

/** The rules a URL is held to when it is registered, when it changes and before every attempt. */
export type TargetPolicy = (raw: string) => Promise<WebhookTarget | null>;

export function targetPolicy(
  isOwnHost: (hostname: string) => boolean,
  isCustomDomain: (hostname: string) => Promise<boolean>,
): TargetPolicy {
  return async (raw) => {
    const parsed = parseWebhookUrl(raw);
    if (!parsed || isOwnHost(parsed.hostname) || await isCustomDomain(parsed.hostname)) return null;
    return parsed;
  };
}

/**
 * `WEBHOOK_ALLOWED_INTERNAL_HOSTS`: exact host names, separated by commas,
 * whose addresses are not checked. Every other rule still holds, so a name
 * that no URL could have is a mistake in the setting. The error does not name
 * it, because it is logged.
 */
export function parseAllowedInternalHosts(raw: string | undefined): ReadonlySet<string> {
  // `String`, since a variable in a Worker's configuration can be a number or an object.
  const names = String(raw ?? "").split(",").map((name) => name.trim().toLowerCase()).filter((name) => name !== "");
  for (const [i, name] of names.entries()) {
    if (parseWebhookUrl(`https://${name}/`)?.hostname !== name) {
      throw new Error(`WEBHOOK_ALLOWED_INTERNAL_HOSTS: name ${i + 1} of ${names.length} is not a host name a webhook URL can have`);
    }
  }
  return new Set(names);
}

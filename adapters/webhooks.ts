import type { SiteHostStore } from "../core/site/repository";
import type { SqlClient } from "../core/sql/port";
import type { WebhookDeps } from "../core/webhook/deliver";
import { parseWebhookSecretKeys, type WebhookKeyRing } from "../core/webhook/keys";
import { ownHosts, parseAllowedInternalHosts, targetPolicy, type OwnHostsConfig } from "../core/webhook/target";
import type { WebhookTransport } from "../core/webhook/transport";
import type { EventRecorder } from "./sql/events";
import { SqlWebhookStore } from "./sql/webhooks";
import { WebCryptoWebhookSecretBox } from "./webcrypto/webhook-secrets";

export type WebhookEnv = { WEBHOOK_SECRET_KEYS?: string; WEBHOOK_ALLOWED_INTERNAL_HOSTS?: string };

export type WebhookSettings = { keys: WebhookKeyRing; allowedInternalHosts: ReadonlySet<string> };

export type WebhookParts = {
  sql: SqlClient;
  events: EventRecorder;
  siteHosts: Pick<SiteHostStore, "find">;
  hosts: OwnHostsConfig;
  transport: (allowedInternalHosts: ReadonlySet<string>) => WebhookTransport;
  wake: WebhookDeps["wake"];
};

let loggedError: string | undefined;

/**
 * Null, which leaves webhooks off, without `WEBHOOK_SECRET_KEYS` or with a
 * setting that cannot be used. File delivery and everything else must not stop
 * for a mistake here, so it is logged, once for each process or isolate.
 */
export function parseWebhookSettings(env: WebhookEnv): WebhookSettings | null {
  if (!env.WEBHOOK_SECRET_KEYS) return null;
  try {
    return {
      keys: parseWebhookSecretKeys(env.WEBHOOK_SECRET_KEYS),
      allowedInternalHosts: parseAllowedInternalHosts(env.WEBHOOK_ALLOWED_INTERNAL_HOSTS),
    };
  } catch (error) {
    const message = `Webhooks are off. ${(error as Error).message}`;
    if (message !== loggedError) console.error(message);
    loggedError = message;
    return null;
  }
}

/** The webhook half of a composition root. Null, so every route answers 501, without settings. */
export function buildWebhooks(settings: WebhookSettings | null, { sql, events, siteHosts, hosts, transport, wake }: WebhookParts): WebhookDeps | null {
  if (!settings) return null;
  return {
    store: new SqlWebhookStore(sql, events),
    secrets: new WebCryptoWebhookSecretBox(settings.keys),
    policy: targetPolicy(ownHosts(hosts), async (hostname) => {
      const host = await siteHosts.find(hostname);
      // An unverified claim is anyone's to make, so it must not block the real owner's receiver.
      return host !== null && host.releasedAt === null && (host.kind === "subdomain" || host.verifiedAt !== null);
    }),
    transport: transport(settings.allowedInternalHosts),
    wake,
  };
}

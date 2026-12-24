import type { SiteHostStore } from "../core/site/repository";
import type { SqlClient } from "../core/sql/port";
import type { WebhookDeps } from "../core/webhook/deliver";
import { parseWebhookSecretKeys } from "../core/webhook/keys";
import { ownHosts, parseAllowedInternalHosts, targetPolicy, type OwnHostsConfig } from "../core/webhook/target";
import type { WebhookTransport } from "../core/webhook/transport";
import type { EventRecorder } from "./sql/events";
import { SqlWebhookStore } from "./sql/webhooks";
import { WebCryptoWebhookSecretBox } from "./webcrypto/webhook-secrets";

export type WebhookEnv = { WEBHOOK_SECRET_KEYS?: string; WEBHOOK_ALLOWED_INTERNAL_HOSTS?: string };

export type WebhookParts = {
  sql: SqlClient;
  events: EventRecorder;
  siteHosts: Pick<SiteHostStore, "find">;
  hosts: OwnHostsConfig;
  transport: (allowedInternalHosts: ReadonlySet<string>) => WebhookTransport;
  wake: WebhookDeps["wake"];
};

/** The webhook half of a composition root. Null, so every route answers 501, until `WEBHOOK_SECRET_KEYS` is set. */
export function buildWebhooks(env: WebhookEnv, { sql, events, siteHosts, hosts, transport, wake }: WebhookParts): WebhookDeps | null {
  if (!env.WEBHOOK_SECRET_KEYS) return null;
  return {
    store: new SqlWebhookStore(sql, events),
    secrets: new WebCryptoWebhookSecretBox(parseWebhookSecretKeys(env.WEBHOOK_SECRET_KEYS)),
    policy: targetPolicy(ownHosts(hosts), async (hostname) => {
      const host = await siteHosts.find(hostname);
      // An unverified claim is anyone's to make, so it must not block the real owner's receiver.
      return host !== null && host.releasedAt === null && (host.kind === "subdomain" || host.verifiedAt !== null);
    }),
    transport: transport(parseAllowedInternalHosts(env.WEBHOOK_ALLOWED_INTERNAL_HOSTS)),
    wake,
  };
}

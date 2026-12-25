import { SqlWebhookStore } from "../sql/webhooks";
import { EventRecorder } from "../sql/events";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "./sqlite-node";
import { WebCryptoWebhookSecretBox } from "../webcrypto/webhook-secrets";
import type { Actor, EventType } from "../../core/event/model";
import type { SqlClient } from "../../core/sql/port";
import type { WebhookDeps } from "../../core/webhook/deliver";
import { parseWebhookSecretKeys } from "../../core/webhook/keys";
import type { SecretOwner, SigningSecret } from "../../core/webhook/secret";
import { WebhookService } from "../../core/webhook/service";
import { targetPolicy, type WebhookTarget } from "../../core/webhook/target";
import { resealSecrets, webhookUpkeep } from "../../core/webhook/housekeeping";
import type { AttemptOutcome, LookupError, WebhookRequest, WebhookTransport } from "../../core/webhook/transport";

// A webhook world on real SQLite, with only the network and the queue replaced.

export const USER: Actor = { type: "user", userId: "sub|alice@example.com" };

export function secretBox(active: number, ...others: number[]): WebCryptoWebhookSecretBox {
  const keys = Object.fromEntries([active, ...others].map((n) => [`k${n}`, Buffer.alloc(32, n).toString("base64")]));
  return new WebCryptoWebhookSecretBox(parseWebhookSecretKeys(JSON.stringify({ active: `k${active}`, keys })));
}

export type Sent = { url: string; headers: Record<string, string>; body: string };

export class FakeTransport implements WebhookTransport {
  readonly sent: Sent[] = [];
  problem: LookupError | null = null;
  answer: (sent: Sent) => AttemptOutcome | Promise<AttemptOutcome> = () => ({ status: 200, retryAfter: null });

  async checkAddress(): Promise<LookupError | null> {
    return this.problem;
  }

  async send(target: WebhookTarget, { headers, body }: WebhookRequest): Promise<AttemptOutcome> {
    const sent = { url: target.url, headers, body };
    this.sent.push(sent);
    return this.answer(sent);
  }
}

export async function webhookWorld({ db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS]), secrets = secretBox(1) }: {
  db?: SqlClient; secrets?: WebCryptoWebhookSecretBox;
} = {}) {
  const wakes: (number | undefined)[] = [];
  const wake: WebhookDeps["wake"] = { send: async (_message, options) => { wakes.push(options?.delaySeconds); } };
  const recorder = new EventRecorder(db, { webhooks: true });
  const transport = new FakeTransport();
  const deps: WebhookDeps = {
    store: new SqlWebhookStore(db, recorder), secrets, transport, wake,
    policy: targetPolicy((hostname) => hostname === "serve.example.com", async () => false),
  };
  const service = new WebhookService(deps);
  let assets = 0;

  return {
    db, deps, service, transport, wakes,
    rows: async (sql: string) => (await db.execute(sql)).rows,
    addProject: (id: string) =>
      db.execute("INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES (?1, 'P', 1, 1, 'u1')", [id]),
    async addEndpoint(projectId: string, url: string, events: string[] = ["asset.*"]): Promise<SecretOwner & { secret: SigningSecret }> {
      const made = await service.create(projectId, { url, events, description: null }, USER);
      if (!made.ok) throw new Error(made.reason);
      return { projectId, endpointId: made.value.endpoint.id, secret: made.value.secret };
    },
    /** Writes `count` events the way a store does: with the row they describe. */
    async addEvents(projectId: string, count = 1, type: EventType = "asset.created"): Promise<string[]> {
      const before = Number((await db.execute("SELECT COALESCE(MAX(seq), 0) AS seq FROM events")).rows[0].seq);
      for (let i = 0; i < count; i++) {
        const id = `asset-${++assets}`;
        await recorder.as(USER).batch([
          {
            sql: `INSERT INTO assets (id, filename, content_type, size, created_at, expires_at, status, project_id)
                  VALUES (?1, 'f.zip', 'application/zip', 10, 1, 2, 'pending', ?2)`,
            args: [id, projectId],
          },
          { type, projectId: "a.project_id", assetId: "a.id", data: "json_object('assetId', a.id)", from: "FROM assets a WHERE a.id = ?1", args: [id] },
        ]);
      }
      const { rows } = await db.execute("SELECT id FROM events WHERE seq > ?1 ORDER BY seq", [before]);
      return rows.map((row) => String(row.id));
    },
  };
}

export type WebhookWorld = Awaited<ReturnType<typeof webhookWorld>>;

/** What the schedule does besides sending. */
export const webhookHousekeeping = async (deps: Pick<WebhookDeps, "store" | "secrets">) =>
  ({ ...await webhookUpkeep(deps.store), ...await resealSecrets(deps) });

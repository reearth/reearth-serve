import type { Actor, EndpointField, EventFilter, EventType } from "../event/model";
import { wakeAt, type WebhookDeps } from "./deliver";
import { SECRET_ROTATION_MS, type WebhookDelivery, type WebhookEndpoint } from "./model";
import type { DeliveryStatus, EndpointPatch, ListedDelivery, ManualRefusal, ReplaySelection } from "./repository";
import { newSigningSecret, type SecretOwner, type SigningSecret } from "./secret";
import type { LookupError } from "./transport";

export type UrlRefusal = LookupError | "refused_url";
export type Refused<R> = { ok: false; reason: R };
export type Outcome<T, R> = { ok: true; value: T } | Refused<R>;

/** The only shape that carries a secret, answered once. */
export type EndpointWithSecret = { endpoint: WebhookEndpoint; secret: SigningSecret };

const refused = <R>(reason: R): Refused<R> => ({ ok: false, reason });

/** Managing the endpoints of a project the caller was already allowed to manage. */
export class WebhookService {
  constructor(private readonly deps: WebhookDeps) {}

  list(projectId: string): Promise<WebhookEndpoint[]> {
    return this.deps.store.list(projectId);
  }

  find(projectId: string, id: string): Promise<WebhookEndpoint | null> {
    return this.deps.store.find(projectId, id);
  }

  async create(
    projectId: string, input: { url: string; events: EventFilter[]; description: string | null }, actor: Actor,
  ): Promise<Outcome<EndpointWithSecret, UrlRefusal | "too_many" | "project_gone" | "not_found">> {
    const url = await this.checkUrl(input.url);
    if (!url.ok) return url;
    const id = `wh_${crypto.randomUUID().replaceAll("-", "")}`;
    const secret = newSigningSecret();
    const sealed = await this.deps.secrets.seal(secret, { endpointId: id, projectId });
    const created = await this.deps.store.create({ ...input, id, projectId, url: url.value, secret: sealed }, actor);
    if (created !== "created") return refused(created);
    const endpoint = await this.deps.store.find(projectId, id);
    return endpoint ? { ok: true, value: { endpoint, secret } } : refused("not_found");
  }

  async update(projectId: string, id: string, patch: EndpointPatch, actor: Actor): Promise<Outcome<WebhookEndpoint, UrlRefusal | "not_found">> {
    const current = await this.deps.store.find(projectId, id);
    if (!current) return refused("not_found");
    const next = { ...patch };
    if (patch.url !== undefined) {
      const url = await this.checkUrl(patch.url);
      if (!url.ok) return url;
      next.url = url.value;
    }
    const fields = (["url", "events", "description", "enabled"] as const).filter(
      (field) => next[field] !== undefined && JSON.stringify(next[field]) !== JSON.stringify(current[field]),
    ) satisfies EndpointField[];
    if (fields.length > 0) {
      const changes = Object.fromEntries(fields.map((field) => [field, next[field]])) as EndpointPatch;
      await this.deps.store.update(projectId, id, changes, fields, actor);
    }
    const updated = await this.deps.store.find(projectId, id);
    return updated ? { ok: true, value: updated } : refused("not_found");
  }

  delete(projectId: string, id: string, actor: Actor): Promise<boolean> {
    return this.deps.store.delete(projectId, id, actor);
  }

  async rotateSecret(projectId: string, id: string, actor: Actor): Promise<EndpointWithSecret | null> {
    if (!await this.deps.store.find(projectId, id)) return null;
    const secret = newSigningSecret();
    const sealed = await this.deps.secrets.seal(secret, { endpointId: id, projectId });
    await this.deps.store.rotateSecret(projectId, id, sealed, Date.now() + SECRET_ROTATION_MS, actor);
    const endpoint = await this.deps.store.find(projectId, id);
    return endpoint && { endpoint, secret };
  }

  listDeliveries(projectId: string, id: string, query: { status?: DeliveryStatus; limit: number; cursor?: string }): Promise<ListedDelivery> {
    return this.deps.store.listDeliveries(projectId, id, query);
  }

  /** The event it sends is made up and never enters the event log. */
  async test(endpoint: SecretOwner, eventType: EventType): Promise<Outcome<WebhookDelivery, ManualRefusal>> {
    const eventId = `evt_${crypto.randomUUID().replaceAll("-", "")}`;
    return this.queued(await this.deps.store.createTest(endpoint, { eventId, eventType }));
  }

  async replay(endpoint: SecretOwner, selection: ReplaySelection): Promise<Outcome<WebhookDelivery[], ManualRefusal>> {
    return this.queued(await this.deps.store.replay(endpoint, selection));
  }

  private async queued<T extends object>(made: T | ManualRefusal): Promise<Outcome<T, ManualRefusal>> {
    if (typeof made === "string") return refused(made);
    await wakeAt(this.deps, Date.now());
    return { ok: true, value: made };
  }

  private async checkUrl(raw: string): Promise<Outcome<string, UrlRefusal>> {
    const target = await this.deps.policy(raw);
    if (!target) return refused("refused_url");
    const problem = await this.deps.transport.checkAddress(target);
    return problem ? refused(problem) : { ok: true, value: target.url };
  }
}

import { notFoundResponse, problem } from "../errors";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { describeRoute } from "hono-openapi";
import { param, query, jsonBody } from "../request";
import type { z } from "zod";
import { accessCtx, authorizeProject, deniedResponse } from "../auth/access";
import { actorOf, type Actor } from "../event/model";
import { jsonError, jsonResponse } from "../openapi";
import type { AppEnv } from "../types";
import { idParamSchema } from "../../shared/openapi";
import {
  createWebhookBodySchema, replayWebhookBodySchema, testWebhookBodySchema, updateWebhookBodySchema, webhookDeliveryListResponseSchema,
  webhookDeliveryQuerySchema, webhookDeliveryResponseSchema, webhookDeliverySchema, webhookEndpointSchema, webhookListResponseSchema,
  webhookParamSchema, webhookReplayResponseSchema, webhookResponseSchema, webhookSecretResponseSchema,
} from "../../shared/webhooks";
import { ENDPOINTS_PER_PROJECT, MANUAL_DELIVERIES_PER_MINUTE, type WebhookDelivery, type WebhookEndpoint } from "./model";
import type { DeliveryStatus, ManualRefusal } from "./repository";
import type { UrlRefusal, WebhookService } from "./service";

const OFF = "Webhooks are not configured on this server";
const NOT_FOUND = "Project or webhook not found";
const UNAVAILABLE = "The server is busy, access could not be checked, or the host of a given url could not be looked up. The code says which";

const URL_ERRORS: Record<UrlRefusal, string> = {
  refused_url: "url must be https on the default port, with a public host name that is not this server's own",
  refused_address: "The host of url has no address, or one that webhooks may not be sent to",
  dns: "Looking up the host of url failed. Try again",
};

const guardResponses = {
  401: jsonError("Authentication required"),
  403: jsonError("Forbidden"),
  501: jsonError(OFF),
};

const manualResponses = {
  ...guardResponses,
  400: jsonError("Bad request"),
  404: jsonError(NOT_FOUND),
  409: jsonError("The webhook is disabled"),
  429: jsonError(`More than ${MANUAL_DELIVERIES_PER_MINUTE} test and replay deliveries in the project within a minute`),
};

/** Adds the routes to the app mounted at `/api/v1/projects`. `get` answers null while webhooks are off. */
export function registerProjectWebhookRoutes(
  app: Hono<AppEnv>, get: (c: Context<AppEnv>) => WebhookService | null, guards = app,
): void {
  // Ahead of the validators, so a caller without access learns nothing from a 400.
  const guard: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (!get(c)) return problem(c, "webhooks_unavailable", OFF);
    if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
    const access = await authorizeProject(accessCtx(c), c.req.param("id") ?? "", "manage_webhooks");
    if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });
    await next();
  };
  guards.use("/:id/webhooks/*", guard);

  const service = (c: Context<AppEnv>): WebhookService => {
    const found = get(c);
    if (!found) throw new Error("webhook route reached without its guard");
    return found;
  };

  app.get("/:id/webhooks",
    describeRoute({
      tags: ["Webhooks"],
      summary: "List webhooks of a project",
      description: "Secrets are never listed. Admin or above.",
      responses: {
        200: jsonResponse("Webhooks in the project", webhookListResponseSchema),
        ...guardResponses,
        404: jsonError("Project not found"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const webhooks = await service(c).list(c.req.valid("param").id);
      return c.json({ webhooks: webhooks.map(toEndpointDto) });
    },
  );

  app.post("/:id/webhooks",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Create a webhook",
      description:
        "Sends the project's events to an `https` endpoint, signed as Standard Webhooks describes. The signing secret is in this response only. " +
        `A project has at most ${ENDPOINTS_PER_PROJECT} webhooks. Admin or above.`,
      responses: {
        201: jsonResponse("Webhook created", webhookSecretResponseSchema),
        400: jsonError("Bad request"),
        ...guardResponses,
        404: jsonError(NOT_FOUND),
        409: jsonError("The project has the maximum number of webhooks"),
        503: jsonError(UNAVAILABLE),
      },
    }),
    param(idParamSchema),
    jsonBody(createWebhookBodySchema),
    async (c) => {
      const { url, events, description } = c.req.valid("json");
      const created = await service(c).create(c.req.valid("param").id, { url, events, description: description || null }, webhookActor(c));
      if (created.ok) return noStore(c).json({ webhook: toEndpointDto(created.value.endpoint), secret: created.value.secret }, 201);
      if (created.reason === "project_gone") return notFoundResponse(c, "project_not_found");
      if (created.reason === "not_found") return notFound(c);
      if (created.reason === "too_many") return problem(c, "limit_reached", `A project can have at most ${ENDPOINTS_PER_PROJECT} webhooks`);
      return urlRefusal(c, created.reason);
    },
  );

  app.get("/:id/webhooks/:webhookId",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Get a webhook",
      description: "Admin or above.",
      responses: {
        200: jsonResponse("Webhook details", webhookResponseSchema),
        ...guardResponses,
        404: jsonError(NOT_FOUND),
      },
    }),
    param(webhookParamSchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      const webhook = await service(c).find(id, webhookId);
      return webhook ? c.json({ webhook: toEndpointDto(webhook) }) : notFound(c);
    },
  );

  app.patch("/:id/webhooks/:webhookId",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Update a webhook",
      description: "Deliveries already owed go to the new URL. Admin or above.",
      responses: {
        200: jsonResponse("Webhook updated", webhookResponseSchema),
        400: jsonError("Bad request"),
        ...guardResponses,
        404: jsonError(NOT_FOUND),
        503: jsonError(UNAVAILABLE),
      },
    }),
    param(webhookParamSchema),
    jsonBody(updateWebhookBodySchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      const { description, ...rest } = c.req.valid("json");
      const patch = description === undefined ? rest : { ...rest, description: description || null };
      const updated = await service(c).update(id, webhookId, patch, webhookActor(c));
      if (updated.ok) return c.json({ webhook: toEndpointDto(updated.value) });
      return updated.reason === "not_found" ? notFound(c) : urlRefusal(c, updated.reason);
    },
  );

  app.delete("/:id/webhooks/:webhookId",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Delete a webhook",
      description: "Its deliveries are deleted with it. Admin or above.",
      responses: {
        204: { description: "Webhook deleted" },
        ...guardResponses,
        404: jsonError(NOT_FOUND),
      },
    }),
    param(webhookParamSchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      return await service(c).delete(id, webhookId, webhookActor(c)) ? c.body(null, 204) : notFound(c);
    },
  );

  app.post("/:id/webhooks/:webhookId/rotate-secret",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Rotate a webhook's secret",
      description:
        "Answers a new signing secret, in this response only. For 24 hours each delivery is signed with the old secret as well. Admin or above.",
      responses: {
        200: jsonResponse("New secret", webhookSecretResponseSchema),
        ...guardResponses,
        404: jsonError(NOT_FOUND),
      },
    }),
    param(webhookParamSchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      const rotated = await service(c).rotateSecret(id, webhookId, webhookActor(c));
      return rotated ? noStore(c).json({ webhook: toEndpointDto(rotated.endpoint), secret: rotated.secret }) : notFound(c);
    },
  );

  app.post("/:id/webhooks/:webhookId/test",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Send a test event",
      description: "Queues a made-up event of the given type, marked `test: true` in its body. It never enters the event log. Admin or above.",
      responses: { 202: jsonResponse("Delivery queued", webhookDeliveryResponseSchema), ...manualResponses },
    }),
    param(webhookParamSchema),
    jsonBody(testWebhookBodySchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      if (!await service(c).find(id, webhookId)) return notFound(c);
      const sent = await service(c).test({ projectId: id, endpointId: webhookId }, c.req.valid("json").type);
      return sent.ok ? c.json({ delivery: toDeliveryDto(sent.value) }, 202) : manualRefusal(c, sent.reason);
    },
  );

  app.get("/:id/webhooks/:webhookId/deliveries",
    describeRoute({
      tags: ["Webhooks"],
      summary: "List deliveries of a webhook",
      description: "Newest first. A delivery is kept for 30 days. Admin or above.",
      responses: {
        200: jsonResponse("Deliveries of the webhook", webhookDeliveryListResponseSchema),
        400: jsonError("Bad request"),
        ...guardResponses,
        404: jsonError(NOT_FOUND),
      },
    }),
    param(webhookParamSchema),
    query(webhookDeliveryQuerySchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      const { status, limit, cursor } = c.req.valid("query");
      if (!await service(c).find(id, webhookId)) return notFound(c);
      const page = await service(c).listDeliveries(id, webhookId, { status, cursor, limit: pageSize(limit) });
      return c.json({ ...page, deliveries: page.deliveries.map(toDeliveryDto) });
    },
  );

  app.post("/:id/webhooks/:webhookId/replay",
    describeRoute({
      tags: ["Webhooks"],
      summary: "Send past events again",
      description:
        "Queues new deliveries, each with its own `webhook-id`, of events still in the event log. `eventIds` names them; IDs that are not events " +
        "of this project are left out. `filter` takes the events whose newest delivery to this webhook failed. Admin or above.",
      responses: { 202: jsonResponse("Deliveries queued", webhookReplayResponseSchema), ...manualResponses },
    }),
    param(webhookParamSchema),
    jsonBody(replayWebhookBodySchema),
    async (c) => {
      const { id, webhookId } = c.req.valid("param");
      const { eventIds, filter } = c.req.valid("json");
      if (!await service(c).find(id, webhookId)) return notFound(c);
      const selection = eventIds ? { eventIds } : { failedSince: filter?.after ?? 0 };
      const sent = await service(c).replay({ projectId: id, endpointId: webhookId }, selection);
      return sent.ok ? c.json({ deliveries: sent.value.map(toDeliveryDto) }, 202) : manualRefusal(c, sent.reason);
    },
  );
}

function webhookActor(c: Context<AppEnv>): Actor {
  const user = c.get("user");
  if (!user) throw new Error("webhook route reached without its guard");
  return actorOf(user);
}

function notFound(c: Context<AppEnv>) {
  return notFoundResponse(c, "webhook_not_found");
}

function noStore(c: Context<AppEnv>): Context<AppEnv> {
  c.header("Cache-Control", "no-store");
  return c;
}

function urlRefusal(c: Context<AppEnv>, reason: UrlRefusal) {
  return problem(c, reason === "dns" ? "host_lookup_failed" : "webhook_url_refused", URL_ERRORS[reason]);
}

function manualRefusal(c: Context<AppEnv>, reason: ManualRefusal) {
  if (reason === "not_found") return notFound(c);
  if (reason === "disabled") return problem(c, "webhook_disabled", "The webhook is disabled");
  c.header("Retry-After", "60");
  return problem(c, "rate_limited", "Too many test and replay deliveries; try again in a minute");
}

function pageSize(limit: string | undefined): number {
  const n = parseInt(limit ?? "", 10);
  return n >= 1 ? Math.min(n, 100) : 20;
}

const STATUS: Record<WebhookDelivery["state"], DeliveryStatus> = {
  pending: "pending", sending: "pending", succeeded: "succeeded", dead: "failed",
};

function toEndpointDto(e: WebhookEndpoint): z.infer<typeof webhookEndpointSchema> {
  return {
    id: e.id, projectId: e.projectId, url: e.url, description: e.description, events: e.events, enabled: e.enabled,
    disabledReason: e.disabledReason, consecutiveFailures: e.consecutiveFailures, failingSince: e.failingSince,
    previousSecretUntil: e.previousSecretUntil, createdAt: e.createdAt, updatedAt: e.updatedAt,
  };
}

function toDeliveryDto(d: WebhookDelivery): z.infer<typeof webhookDeliverySchema> {
  return {
    id: d.id, eventId: d.eventId, eventType: d.eventType, kind: d.kind, replay: d.replay, status: STATUS[d.state], attempts: d.attempts,
    nextAttemptAt: d.state === "pending" ? d.nextAttemptAt : null, httpStatus: d.httpStatus, error: d.error, durationMs: d.durationMs, leftOut: d.leftOut,
    createdAt: d.createdAt, updatedAt: d.updatedAt,
  };
}

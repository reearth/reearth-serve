import { z } from "zod";
import { EVENT_TYPES, isEventFilter } from "../core/event/model";
import { DELIVERY_ERRORS, MAX_REPLAY } from "../core/webhook/model";
import { MAX_URL_LENGTH } from "../core/webhook/target";
import { component, enumComponent, int64Schema, responseEnum } from "./api";
import { paginationQuerySchema } from "./openapi";

const eventTypeSchema = enumComponent("EventType", z.enum(EVENT_TYPES as [typeof EVENT_TYPES[number], ...typeof EVENT_TYPES]));
const disabledReasonSchema = responseEnum(z.enum(["manual", "failures", "gone"]).describe(
  "`manual`: turned off through the API. `failures`: 50 failed attempts in a row over at least 24 hours. `gone`: the receiver answered 410.",
), "WebhookDisabledReason");
const deliveryErrorSchema = responseEnum(z.enum(DELIVERY_ERRORS), "WebhookDeliveryError");
const deliveryKindSchema = responseEnum(z.enum(["event", "replay", "test"]), "WebhookDeliveryKind");
const deliveryStatusSchema = enumComponent("WebhookDeliveryStatus", z.enum(["pending", "succeeded", "failed"]).describe(
  "`failed` is final: no attempt is left. A failed attempt that will be repeated is `pending`.",
));

const urlSchema = z.string().max(MAX_URL_LENGTH).describe(
  "An `https` URL on the default port, with a public host name. IP addresses, user names, fragments and this server's own hosts are refused, " +
  "and so is a host with any address that is not public.",
);
const eventsSchema = z.array(z.string().refine(isEventFilter, { message: "not an event type, a prefix such as `asset.*`, or `*`" }))
  .min(1).max(50).describe("Event types, prefixes such as `asset.version.*`, or `*`.");
const descriptionSchema = z.string().max(500).regex(/^[^\p{Cc}\p{Bidi_Control}]*$/u, "must not contain control or text direction characters").nullable();

export const webhookEndpointSchema = component("WebhookEndpoint", z.object({
  id: z.string(),
  projectId: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  events: z.array(z.string()),
  enabled: z.boolean(),
  disabledReason: disabledReasonSchema.nullable(),
  consecutiveFailures: int64Schema,
  failingSince: int64Schema.nullable(),
  previousSecretUntil: int64Schema.nullable().describe("Until then, deliveries carry a signature from the old secret as well."),
  createdAt: int64Schema,
  updatedAt: int64Schema,
}));

export const webhookDeliverySchema = component("WebhookDelivery", z.object({
  id: z.string().describe("The `webhook-id` header. The same on every attempt."),
  eventId: z.string(),
  eventType: responseEnum(eventTypeSchema, "EventTypeValue"),
  kind: deliveryKindSchema,
  replay: int64Schema.describe("0 for the first delivery of an event to this endpoint, then 1, 2 and so on."),
  status: responseEnum(deliveryStatusSchema, "WebhookDeliveryStatusValue"),
  attempts: int64Schema,
  nextAttemptAt: int64Schema.nullable(),
  httpStatus: z.number().meta({ type: "integer" }).nullable(),
  error: deliveryErrorSchema.nullable().describe("Why the last attempt failed. The response body is never kept."),
  durationMs: int64Schema.nullable(),
  leftOut: int64Schema.describe(
    "0 for a delivery. Else, with the error `project_limit`, how many deliveries were never made between `createdAt` and " +
    "`updatedAt`, because the project was owed too many. `eventId` is the first of their events; the event log has the others.",
  ),
  createdAt: int64Schema,
  updatedAt: int64Schema,
}));

export const webhookResponseSchema = component("WebhookResponse", z.object({ webhook: webhookEndpointSchema }));
export const webhookListResponseSchema = component("WebhookListResponse", z.object({ webhooks: z.array(webhookEndpointSchema) }));
export const webhookSecretResponseSchema = component("WebhookSecretResponse", z.object({
  webhook: webhookEndpointSchema,
  secret: z.string().describe("The signing secret. It is in this response only."),
}));
export const webhookDeliveryResponseSchema = component("WebhookDeliveryResponse", z.object({ delivery: webhookDeliverySchema }));
export const webhookDeliveryListResponseSchema = component("WebhookDeliveryListResponse", z.object({
  deliveries: z.array(webhookDeliverySchema),
  cursor: z.string().optional(),
}));
export const webhookReplayResponseSchema = component("WebhookReplayResponse", z.object({
  deliveries: z.array(webhookDeliverySchema),
}));

export const createWebhookBodySchema = component("CreateWebhookRequest", z.strictObject({
  url: urlSchema,
  events: eventsSchema,
  description: descriptionSchema.optional(),
}));

export const updateWebhookBodySchema = component("UpdateWebhookRequest", z.strictObject({
  url: urlSchema.optional(),
  events: eventsSchema.optional(),
  description: descriptionSchema.optional(),
  enabled: z.boolean().optional().describe("Turning an endpoint off ends the deliveries it is still owed. Turning it on clears its failure count."),
}));

export const testWebhookBodySchema = component("TestWebhookRequest", z.strictObject({ type: eventTypeSchema }));

export const replayWebhookBodySchema = component("ReplayWebhookRequest", z.strictObject({
  eventIds: z.array(z.string().max(64)).min(1).max(MAX_REPLAY).optional(),
  filter: z.strictObject({
    status: z.literal("failed").meta({ "x-enum-varnames": ["ReplayWebhookRequestFilterStatusFailed"] }),
    after: int64Schema.int().min(0).optional().describe("Unix milliseconds. Only deliveries created then or later."),
  }).optional(),
}).refine((body) => (body.eventIds === undefined) !== (body.filter === undefined), { message: "give either eventIds or filter" })
  .describe(`Either \`eventIds\` or \`filter\`. One call replays at most ${MAX_REPLAY} events, oldest first; call again for the rest.`));

export const webhookParamSchema = z.object({ id: z.string(), webhookId: z.string() });
export const webhookDeliveryQuerySchema = paginationQuerySchema.extend({ status: deliveryStatusSchema.optional() });

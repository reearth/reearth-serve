import { z } from "zod";
import { ACTOR_TYPES, EVENT_TYPES } from "../core/event/model";
import { component } from "./api";

export const EVENTS_DEFAULT_LIMIT = 50;
export const EVENTS_MAX_LIMIT = 200;
/** The `cursor` of a follower that wants only what happens from now on. */
export const LATEST_CURSOR = "latest";

export const eventSchema = component("Event", z.object({
  id: z.string(),
  type: z.string().meta({ "x-extensible-enum": EVENT_TYPES }).describe("Such as `asset.version.created`. New types can be added."),
  schemaVersion: z.number().int().meta({ minimum: undefined, maximum: undefined }).describe("Fields can be added within a version. Removing or changing one takes a new version."),
  timestamp: z.string().describe("ISO 8601, in UTC."),
  projectId: z.string(),
  actor: z.object({
    type: z.string().meta({ "x-extensible-enum": ACTOR_TYPES }),
    id: z.string().nullable().describe("For a user, a random ID used only in this project's events. Null for the system."),
    userId: z.string().optional().describe("The user behind `id`. Absent once that person was erased."),
  }),
  data: z.record(z.string(), z.unknown()).describe("IDs, numbers, types and statuses. The fields depend on `type`."),
}));

export const eventListResponseSchema = component("EventListResponse", z.object({
  events: z.array(eventSchema),
  cursor: z.string().optional().describe(
    "Pass it back for the next page. With `order=desc` it is absent on the last page. With `order=asc` it is always present, also on an empty page, so a client can keep asking for what is new.",
  ),
}));

const instant = z.iso.datetime({ offset: true });

export const eventListQuerySchema = z.object({
  type: z.string().optional().describe("An exact type, or a prefix ending in `.*` such as `asset.version.*`."),
  assetId: z.string().min(1).max(200).optional(),
  after: instant.optional().describe("ISO 8601, inclusive."),
  before: instant.optional().describe("ISO 8601, exclusive."),
  limit: z.string().regex(/^[1-9]\d{0,2}$/).refine((value) => Number(value) <= EVENTS_MAX_LIMIT).optional()
    .describe(`Page size, 1 to ${EVENTS_MAX_LIMIT}. Default ${EVENTS_DEFAULT_LIMIT}.`),
  order: z.enum(["asc", "desc"]).optional().describe("`desc` (default) reads back from the newest. `asc` follows the log forward."),
  cursor: z.string().max(100).optional().describe(
    `The \`cursor\` of the page before, with the same \`order\`. \`${LATEST_CURSOR}\` with \`order=asc\` answers an empty page whose cursor starts at the end of the log.`,
  ),
});

export type EventListResponse = z.infer<typeof eventListResponseSchema>;

/** What an ID in the log can look like. `container/event-warehouse/server.py` refuses a whole erasure over any other. */
export const PROJECT_ID = /^[A-Za-z0-9_-]{1,200}$/;

export const eraseEventsBodySchema = component("EraseEventsRequest", z.union([
  z.strictObject({ userId: z.string().min(1).max(500) }),
  z.strictObject({ projectId: z.string().regex(PROJECT_ID) }),
]));
export type EraseEventsBody = z.infer<typeof eraseEventsBodySchema>;

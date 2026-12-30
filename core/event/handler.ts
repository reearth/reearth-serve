import { invalidField, problem } from "../errors";
import type { Context, Hono } from "hono";
import { describeRoute, validator as zValidator } from "hono-openapi";
import { param, query } from "../request";
import { EVENTS_DEFAULT_LIMIT, LATEST_CURSOR, eraseEventsBodySchema, eventListQuerySchema, eventListResponseSchema } from "../../shared/events";
import { idParamSchema } from "../../shared/openapi";
import { accessCtx, authorizeProject, deniedResponse } from "../auth/access";
import { limitedBody } from "../body-limit";
import { jsonError, jsonResponse } from "../openapi";
import type { AppEnv } from "../types";
import { decodeEventCursor } from "./cursor";
import { erase } from "./erasure";
import { CursorAheadOfLog, followFromNow, listEvents } from "./list";
import type { EventLog } from "./log";
import { isEventFilter } from "./model";
import { requireOperator } from "./operator-auth";
import type { EventStore } from "./repository";

export function registerProjectEventRoutes(app: Hono<AppEnv>, get: (c: Context<AppEnv>) => EventStore) {
  app.get("/:id/events",
    describeRoute({
      tags: ["Projects"],
      summary: "List events of a project",
      description:
        "What happened to the project's assets, versions, site hosts and webhooks. Covers the live log: the last 30 days, " +
        "or the whole retention period on a server without a warehouse. Admin or above.",
      responses: {
        200: jsonResponse("Events", eventListResponseSchema),
        400: jsonError("The cursor is ahead of the event log (`cursor_ahead`). Start again without it"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project not found"),
      },
    }),
    param(idParamSchema),
    query(eventListQuerySchema),
    async (c) => {
      if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
      const access = await authorizeProject(accessCtx(c), c.req.valid("param").id, "manage_webhooks");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });

      const { type, assetId, after, before, limit, order = "desc", cursor } = c.req.valid("query");
      if (type !== undefined && !isEventFilter(type)) return invalidField(c, "type", "Unknown event type");
      const projectId = access.value.id;
      if (cursor === LATEST_CURSOR) {
        return order === "asc"
          ? c.json(await followFromNow(get(c), projectId))
          : invalidField(c, "cursor", `cursor=${LATEST_CURSOR} needs order=asc`);
      }
      const fromSeq = cursor === undefined ? undefined : decodeEventCursor(cursor, order);
      if (fromSeq === null) return invalidField(c, "cursor", "Invalid cursor");
      try {
        return c.json(await listEvents(get(c), {
          projectId, type, assetId, order, fromSeq,
          after: after === undefined ? undefined : Date.parse(after),
          before: before === undefined ? undefined : Date.parse(before),
          limit: limit === undefined ? EVENTS_DEFAULT_LIMIT : Number(limit),
        }));
      } catch (e) {
        if (!(e instanceof CursorAheadOfLog)) throw e;
        return problem(c, "cursor_ahead", "The cursor is ahead of the log, which was restored to an earlier state. Start again without it");
      }
    },
  );
}

/** Mount under `/api/internal/events`, before the internal API's own check. The route has a secret of its own. */
export function registerInternalEventRoutes(app: Hono<AppEnv>, get: (c: Context<AppEnv>) => Pick<EventLog, "erasure" | "erasureSecret">) {
  app.post("/erasures", describeRoute({ hide: true }), requireOperator("EVENT_ERASURE_SECRET", (c: Context<AppEnv>) => get(c).erasureSecret), limitedBody, zValidator("json", eraseEventsBodySchema), async (c) => {
    const store = get(c).erasure;
    if (await store.hasExporter()) {
      return c.json({ error: "Events are exported to a warehouse. Send this request to the event exporter's POST /erasures" }, 409);
    }
    return c.json(await erase({ store, list: null }, c.req.valid("json"), Date.now()));
  });
}

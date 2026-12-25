import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { limitedBody } from "../../core/body-limit";
import { eraseEventsBodySchema } from "../../shared/events";
import { erase } from "../../core/event/erasure";
import { exporterStatus, type ExporterDeps } from "../../core/event/export";
import { requireOperator } from "../../core/event/operator-auth";

type OperatorDeps = Pick<ExporterDeps, "store" | "erasures" | "list" | "now">;

/** Routes for the operator. Every path needs the secret, also one that does not exist. */
export function exporterApp(secret: string | null, deps: () => OperatorDeps) {
  const app = new Hono();
  app.use("*", requireOperator("OPERATOR_SECRET", () => secret));

  app.get("/status", async (c) => c.json(await exporterStatus(deps())));

  // The warehouse follows in the scheduled job, and so does all that a restore brings back.
  app.post("/erasures", limitedBody, zValidator("json", eraseEventsBodySchema), async (c) => {
    const { store, erasures, list, now } = deps();
    const outcome = await erase({ store: erasures, list }, c.req.valid("json"), now());
    await store.requestTask("erase");
    return c.json(outcome, 202);
  });
  return app;
}

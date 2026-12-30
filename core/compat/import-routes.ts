import { invalidField, notFoundResponse, problem } from "../errors";
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../request";
import { compatBucketParamSchema, compatImportSummarySchema, queueCompatImportsBodySchema } from "../../shared/compat";
import { accessCtx, authorizeProject, deniedResponse } from "../auth/access";
import { jsonError, jsonResponse } from "../openapi";
import type { AppEnv } from "../types";
import { parseBucketName, parseObjectKey, type CompatBucket, type ObjectKey } from "./model";

const LISTED_FAILURES = 100;

async function administered(c: Context<AppEnv>, id: string, rawBucket: string): Promise<CompatBucket | Response> {
  if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
  const access = await authorizeProject(accessCtx(c), id, "manage_compat");
  if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });
  const name = parseBucketName(rawBucket);
  const bucket = name ? await c.get("compat").findBucket(name) : null;
  return bucket?.projectId === access.value.id ? bucket : notFoundResponse(c, "bucket_not_found");
}

export function registerImportRoutes(app: Hono<AppEnv>) {
  app.get("/:id/compat/buckets/:bucket/imports",
    describeRoute({
      tags: ["Projects"],
      summary: "Show the imports of a compat bucket",
      description: "How many objects are queued, being copied, done, skipped and failed, and the latest failures. Admin or above.",
      responses: {
        200: jsonResponse("Import progress", compatImportSummarySchema),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project or bucket not found"),
      },
    }),
    param(compatBucketParamSchema),
    async (c) => {
      const { id, bucket: raw } = c.req.valid("param");
      const bucket = await administered(c, id, raw);
      if (bucket instanceof Response) return bucket;
      return c.json(await c.get("compat").imports.summary(bucket.name, LISTED_FAILURES));
    },
  );

  app.post("/:id/compat/buckets/:bucket/imports",
    describeRoute({
      tags: ["Projects"],
      summary: "Queue objects to import from a compat bucket's upstream",
      description:
        "Queues each key to be copied from the bucket's upstream by the scheduled pass. Queuing a key again retries a failed or skipped copy and " +
        "changes nothing otherwise. A copy never replaces an object the bucket has, and never brings back a deleted one. Admin or above.",
      responses: {
        202: jsonResponse("Queued; the import progress now", compatImportSummarySchema),
        400: jsonError("Bad request"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project or bucket not found"),
        409: jsonError("The bucket has no upstream"),
      },
    }),
    param(compatBucketParamSchema),
    jsonBody(queueCompatImportsBodySchema),
    async (c) => {
      const { id, bucket: raw } = c.req.valid("param");
      const bucket = await administered(c, id, raw);
      if (bucket instanceof Response) return bucket;
      const keys = c.req.valid("json").keys.map(parseObjectKey);
      if (keys.some((key) => key === null)) return invalidField(c, "keys", "Invalid object key");
      if (bucket.upstream === null || !c.get("compatUpstreams")?.find(bucket.upstream, bucket.projectId)) {
        return problem(c, "bucket_without_upstream", "The bucket has no upstream");
      }
      const { imports } = c.get("compat");
      await imports.enqueue(bucket.name, [...new Set(keys as ObjectKey[])], Date.now(), true);
      return c.json(await imports.summary(bucket.name, LISTED_FAILURES), 202);
    },
  );
}

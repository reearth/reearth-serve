import { invalidField, notFoundResponse, problem } from "../errors";
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, jsonBody } from "../request";
import type { AppEnv } from "../types";
import { accessCtx, authorizeProject, deniedResponse } from "../auth/access";
import { ProjectGone } from "../asset/repository";
import { jsonError, jsonResponse } from "../openapi";
import { idParamSchema } from "../../shared/openapi";
import type { z } from "zod";
import {
  compatBucketListSchema, compatBucketParamSchema, compatBucketResponseSchema, compatCredentialListSchema,
  compatCredentialParamSchema, compatCredentialSchema, createCompatBucketBodySchema,
  issueCompatCredentialBodySchema, issuedCompatCredentialSchema, updateCompatBucketBodySchema,
} from "../../shared/compat";
import { isServiceRole } from "../auth/types";
import {
  parseBucketName, parseNewBucketName, type BucketName, type CompatCredential, type CompatProtocol, type CredentialId, type ObjectAccess,
} from "./model";
import { issueAccessKey, type AccessKey } from "./access-key";
import { issueCredential } from "./credential";
import { BUCKET_QUOTA, BucketQuotaReached } from "./repository";
import { s3Origin } from "./s3/app";
import { registerImportRoutes } from "./import-routes";

function logDefaultAccess(
  bucket: BucketName, projectId: string, from: ObjectAccess | null, to: ObjectAccess,
): void {
  console.log(JSON.stringify({ event: "compat_bucket_default_access", bucket, projectId, from, to }));
}

function logUpstream(bucket: BucketName, projectId: string, from: string | null, to: string | null): void {
  console.log(JSON.stringify({ event: "compat_bucket_upstream", bucket, projectId, from, to }));
}

/** One answer for a profile that does not exist and for another project's, so a name cannot be probed. */
const UNKNOWN_UPSTREAM = "Unknown upstream";

function mayName(c: Context<AppEnv>, upstream: string | null, projectId: string): boolean {
  return upstream === null || Boolean(c.get("compatUpstreams")?.find(upstream, projectId));
}

type CredentialChange = { id: CredentialId; projectId: string; protocol: CompatProtocol };

function logCredential(event: "compat_credential_issued" | "compat_credential_revoked", change: CredentialChange & { bucket?: BucketName; role?: string }): void {
  console.log(JSON.stringify({ event, ...change }));
}

function toCredentialDto(c: CompatCredential | AccessKey): z.infer<typeof compatCredentialSchema> {
  const shown = "clientEmail" in c ? { protocol: "gcs" as const, clientEmail: c.clientEmail } : { protocol: "s3" as const, clientEmail: null };
  return {
    id: c.id, projectId: c.projectId, bucket: c.bucket, role: c.role, ...shown,
    label: c.label, createdBy: c.createdBy, createdAt: c.createdAt, revokedAt: c.revokedAt,
  };
}

export function compatApiOrigin(apiHost: string | undefined, baseUrl: string): string | null {
  if (!apiHost) return null;
  return `${new URL(baseUrl).protocol}//${apiHost}`;
}

export function registerProjectCompatRoutes(app: Hono<AppEnv>) {
  app.get("/:id/compat/buckets",
    describeRoute({
      tags: ["Projects"],
      summary: "List compat buckets of a project",
      responses: {
        200: jsonResponse("Buckets in the project", compatBucketListSchema),
        401: jsonError("Authentication required"),
        404: jsonError("Project not found"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
      const access = await authorizeProject(accessCtx(c),c.req.valid("param").id, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found" });
      return c.json({ buckets: await c.get("compat").listBuckets(access.value.id) });
    },
  );

  app.post("/:id/compat/buckets",
    describeRoute({
      tags: ["Projects"],
      summary: "Create a compat bucket",
      description:
        "Creates a bucket name that the storage compatibility API (ADR-019) maps onto this project's assets. " +
        "Names are unique across the server and follow GCS naming; `storage`, `upload`, `download` and `batch` are refused, because the API's own paths start with them. `mount` maps every key under a folder to one archive asset. " +
        "`defaultObjectAccess` is the access a new object gets when its write names no ACL; it is `restricted` unless set to `public`. A project holds at most 20 buckets. Admin or above.",
      responses: {
        201: jsonResponse("Bucket created", compatBucketResponseSchema),
        400: jsonError("The project cannot use the requested bucket upstream (`unknown_upstream`)"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project not found"),
        409: jsonError("Bucket name is taken or the project has reached its limit of buckets"),
      },
    }),
    param(idParamSchema),
    jsonBody(createCompatBucketBodySchema),
    async (c) => {
      if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
      const access = await authorizeProject(accessCtx(c),c.req.valid("param").id, "manage_compat");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });

      const body = c.req.valid("json");
      const name = parseNewBucketName(body.name);
      if (!name) return invalidField(c, "name", "Invalid bucket name");
      const bucket = {
        name, projectId: access.value.id, mount: body.mount ?? null, createdAt: Date.now(),
        defaultObjectAccess: body.defaultObjectAccess ?? "restricted", upstream: body.upstream ?? null,
      };
      if (!mayName(c, bucket.upstream, access.value.id)) return problem(c, "unknown_upstream", UNKNOWN_UPSTREAM);
      try {
        if (!await c.get("compat").insertBucket(bucket)) return problem(c, "name_taken", "Bucket name is taken");
      } catch (e) {
        if (e instanceof ProjectGone) return notFoundResponse(c, "project_not_found");
        if (e instanceof BucketQuotaReached) return problem(c, "limit_reached", `Project has reached its limit of ${BUCKET_QUOTA} buckets`);
        throw e;
      }
      logDefaultAccess(name, access.value.id, null, bucket.defaultObjectAccess);
      if (bucket.upstream !== null) logUpstream(name, access.value.id, null, bucket.upstream);
      return c.json({ bucket }, 201);
    },
  );

  app.patch("/:id/compat/buckets/:bucket",
    describeRoute({
      tags: ["Projects"],
      summary: "Change a compat bucket's default access or upstream",
      description:
        "`defaultObjectAccess` is the access a new object gets when its write names no ACL. It applies to objects created after the change; " +
        "existing objects keep their access. `upstream` names the store that is read for a key the bucket has nothing under, or null to stop. " +
        "Deletes are remembered only while an upstream is set, so one that was cleared and set again shows what was deleted in between. Admin or above.",
      responses: {
        200: jsonResponse("Bucket updated", compatBucketResponseSchema),
        400: jsonError("The project cannot use the replacement upstream (`unknown_upstream`)"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project or bucket not found"),
      },
    }),
    param(compatBucketParamSchema),
    jsonBody(updateCompatBucketBodySchema),
    async (c) => {
      const user = c.get("user");
      if (!user) return problem(c, "authentication_required", "Authentication required");
      const { id, bucket } = c.req.valid("param");
      const access = await authorizeProject(accessCtx(c), id, "manage_compat");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });

      const name = parseBucketName(bucket);
      const { defaultObjectAccess, upstream } = c.req.valid("json");
      if (!mayName(c, upstream ?? null, access.value.id)) return problem(c, "unknown_upstream", UNKNOWN_UPSTREAM);
      const updated = name ? await c.get("compat").updateBucket(access.value.id, name, { defaultObjectAccess, upstream }) : null;
      if (!name || !updated) return notFoundResponse(c, "bucket_not_found");
      const { previous } = updated;
      if (defaultObjectAccess !== undefined) logDefaultAccess(name, access.value.id, previous.defaultObjectAccess, defaultObjectAccess);
      if (upstream !== undefined) logUpstream(name, access.value.id, previous.upstream, upstream);
      return c.json({ bucket: updated.bucket });
    },
  );

  app.delete("/:id/compat/buckets/:bucket",
    describeRoute({
      tags: ["Projects"],
      summary: "Delete a compat bucket",
      description:
        "Deletes an empty bucket and revokes every credential bound to it. A bucket that still maps a key answers 409; " +
        "the assets themselves are never touched. Admin or above.",
      responses: {
        204: { description: "Bucket deleted" },
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project or bucket not found"),
        409: jsonError("Bucket is not empty"),
      },
    }),
    param(compatBucketParamSchema),
    async (c) => {
      if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
      const { id, bucket } = c.req.valid("param");
      const access = await authorizeProject(accessCtx(c),id, "manage_compat");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });

      const name = parseBucketName(bucket);
      const result = name ? await c.get("compat").deleteBucket(access.value.id, name, Date.now()) : "absent";
      if (result === "absent") return notFoundResponse(c, "bucket_not_found");
      if (result === "not_empty") return problem(c, "bucket_not_empty", "Bucket is not empty");
      return c.body(null, 204);
    },
  );

  registerImportRoutes(app);

  app.get("/:id/compat/credentials",
    describeRoute({
      tags: ["Projects"],
      summary: "List compat credentials of a project",
      description: "Revoked credentials stay listed with `revokedAt` set. No private key or secret is ever returned again. Admin or above.",
      responses: {
        200: jsonResponse("Credentials in the project", compatCredentialListSchema),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project not found"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      if (!c.get("user")) return problem(c, "authentication_required", "Authentication required");
      const access = await authorizeProject(accessCtx(c),c.req.valid("param").id, "manage_compat");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });
      const compat = c.get("compat");
      const [credentials, accessKeys] = await Promise.all([
        compat.listCredentials(access.value.id), compat.accessKeys.list(access.value.id),
      ]);
      const all = [...credentials, ...accessKeys].sort((a, b) => a.createdAt - b.createdAt);
      return c.json({ credentials: all.map(toCredentialDto) });
    },
  );

  app.post("/:id/compat/credentials",
    describeRoute({
      tags: ["Projects"],
      summary: "Issue a compat credential",
      description:
        "Issues a credential for one bucket of this project. With `protocol` `gcs`, the default, it generates an RSA-2048 " +
        "key pair and answers with a Google service-account key file; with `s3` it answers with an access key id and " +
        "secret. The private key or the secret is in this response only. Admin or above.",
      responses: {
        201: jsonResponse("Key file, or access key", issuedCompatCredentialSchema),
        400: jsonError("Credentials require a project in a workspace (`project_without_workspace`)"),
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project not found, or the bucket is not in it"),
        501: jsonError("The host of the chosen protocol is not configured"),
      },
    }),
    param(idParamSchema),
    jsonBody(issueCompatCredentialBodySchema),
    async (c) => {
      const user = c.get("user");
      if (!user) return problem(c, "authentication_required", "Authentication required");
      const access = await authorizeProject(accessCtx(c),c.req.valid("param").id, "manage_compat");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });

      if (!access.value.workspaceId) return problem(c, "project_without_workspace", "Credentials need a project in a workspace");
      const body = c.req.valid("json");
      if (!isServiceRole(body.role)) return invalidField(c, "role", "role must be viewer or editor");
      const name = parseBucketName(body.bucket);
      const bucket = name ? await c.get("compat").findBucket(name) : null;
      if (!bucket || bucket.projectId !== access.value.id) return notFoundResponse(c, "bucket_not_found");
      const binding = {
        projectId: bucket.projectId, bucket: bucket.name, role: body.role, label: body.label || null, createdBy: user.id, now: Date.now(),
      };
      const issued = { projectId: bucket.projectId, bucket: bucket.name, role: body.role };

      if (body.protocol === "s3") {
        const s3 = c.get("compatS3");
        if (!s3) return problem(c, "storage_api_unavailable", "The S3 API is not configured");
        const { key, secretAccessKey } = await issueAccessKey(binding, s3.secrets);
        if (!await c.get("compat").accessKeys.insert(key)) return notFoundResponse(c, "bucket_not_found");
        logCredential("compat_credential_issued", { ...issued, id: key.id, protocol: "s3" });
        const endpoint = s3Origin(s3.host, c.get("baseUrl"));
        c.header("Cache-Control", "no-store");
        return c.json({ accessKeyId: key.id, secretAccessKey, endpoint, region: s3.region, bucket: bucket.name }, 201);
      }

      const apiOrigin = compatApiOrigin(c.get("compatApiHost"), c.get("baseUrl"));
      if (!apiOrigin) return problem(c, "storage_api_unavailable", "Storage compatibility API is not configured");

      const { credential, keyFile } = await issueCredential({ ...binding, apiOrigin });
      if (!await c.get("compat").insertCredential(credential)) return notFoundResponse(c, "bucket_not_found");
      logCredential("compat_credential_issued", { ...issued, id: credential.id, protocol: "gcs" });
      c.header("Cache-Control", "no-store");
      return c.json(keyFile, 201);
    },
  );

  app.delete("/:id/compat/credentials/:credentialId",
    describeRoute({
      tags: ["Projects"],
      summary: "Revoke a compat credential",
      description: "Revocation is immediate and idempotent; the first revocation time is kept. Admin or above.",
      responses: {
        204: { description: "Credential revoked" },
        401: jsonError("Authentication required"),
        403: jsonError("Forbidden"),
        404: jsonError("Project or credential not found"),
      },
    }),
    param(compatCredentialParamSchema),
    async (c) => {
      const user = c.get("user");
      if (!user) return problem(c, "authentication_required", "Authentication required");
      const { id, credentialId } = c.req.valid("param");
      const access = await authorizeProject(accessCtx(c),id, "manage_compat");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found", forbiddenAs: 403 });
      const compat = c.get("compat");
      const projectId = access.value.id;
      const credential = credentialId as CredentialId;
      const now = Date.now();
      const protocol = await compat.revokeCredential(projectId, credential, now) ? "gcs"
        : await compat.accessKeys.revoke(projectId, credential, now) ? "s3" : null;
      if (!protocol) return notFoundResponse(c, "credential_not_found");
      logCredential("compat_credential_revoked", { id: credential, projectId, protocol });
      return c.body(null, 204);
    },
  );
}

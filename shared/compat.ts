import { z } from "zod";
import { component, enumComponent, int64Schema, responseEnum, roleSchema, roleValueSchema } from "./api";

export const compatStripRuleSchema = enumComponent("CompatStripRule", z.enum(["none", "skip-top"]));

const mountDescription = "How a key maps to the folder that names one asset: `depth` path segments after `prefix`.";

export const compatMountRuleSchema = component("CompatMountRule", z.object({
  prefix: z.string().refine((p) => p === "" || (p.endsWith("/") && !p.startsWith("/")), {
    message: "prefix must be empty, or end in '/' and not start with it",
  }),
  depth: z.number().int().min(1).max(8),
  strip: responseEnum(compatStripRuleSchema, "CompatStripRuleValue"),
}).describe(mountDescription));

export const compatObjectAccessSchema = enumComponent("CompatObjectAccess", z.enum(["public", "restricted"]).describe(
  "The access a new object in the bucket gets when its write names no ACL. Applied when the object is created: " +
  "changing it never changes an existing object.",
));

export const compatProtocolSchema = enumComponent("CompatProtocol", z.enum(["gcs", "s3"]).describe(
  "The API a credential signs for: the GCS-compatible one or the S3-compatible one.",
));

export const compatBucketSchema = component("CompatBucket", z.object({
  name: z.string(),
  projectId: z.string(),
  mount: compatMountRuleSchema.nullable(),
  createdAt: int64Schema,
  defaultObjectAccess: responseEnum(compatObjectAccessSchema, "CompatObjectAccessValue"),
  upstream: z.string().nullable().describe("The operator's upstream profile that is read for a key this bucket has nothing under."),
}));

const upstreamNameSchema = z.string().min(1).max(63).describe("An upstream profile the operator set up for this project (`COMPAT_UPSTREAMS`).");

const createCompatMountRuleSchema = component("CreateCompatMountRule",
  compatMountRuleSchema.extend({ strip: compatStripRuleSchema }).strict().describe(mountDescription),
);

export const createCompatBucketBodySchema = component("CreateCompatBucketRequest", z.strictObject({
  name: z.string().describe("GCS bucket name rules: 3 to 63 lowercase letters, digits, '-', '_' and '.'. Unique across the server."),
  mount: createCompatMountRuleSchema.optional(),
  defaultObjectAccess: compatObjectAccessSchema.optional().describe("Defaults to `restricted`."),
  upstream: upstreamNameSchema.nullable().optional(),
}));

export const updateCompatBucketBodySchema = component("UpdateCompatBucketRequest", z.strictObject({
  defaultObjectAccess: compatObjectAccessSchema.optional(),
  upstream: upstreamNameSchema.nullable().optional().describe("An upstream profile of this project, or null to stop reading one."),
}).refine((body) => body.defaultObjectAccess !== undefined || body.upstream !== undefined, { message: "Name a field to change" }));

export const MAX_IMPORT_KEYS = 1000;

export const queueCompatImportsBodySchema = component("QueueCompatImportsRequest", z.strictObject({
  keys: z.array(z.string().min(1)).min(1).max(MAX_IMPORT_KEYS).describe("Object keys to copy from the bucket's upstream."),
}));

export const compatImportSummarySchema = component("CompatImportSummary", z.object({
  counts: z.object({
    queued: int64Schema, running: int64Schema, done: int64Schema, skipped: int64Schema, failed: int64Schema,
  }).describe("Steps by state. Nothing remains when `queued` and `running` are 0. A step is skipped when Serve already has the key or it was deleted."),
  failures: z.array(z.object({ key: z.string(), error: z.string().nullable(), attempts: int64Schema, updatedAt: int64Schema }))
    .describe("The latest 100 failed steps. Post a key again to retry it."),
}));

export const compatBucketResponseSchema = component("CompatBucketResponse", z.object({ bucket: compatBucketSchema }));
export const compatBucketListSchema = component("CompatBucketList", z.object({ buckets: z.array(compatBucketSchema) }));

export const issueCompatCredentialBodySchema = component("IssueCompatCredentialRequest", z.strictObject({
  bucket: z.string().describe("The one bucket of this project the credential reaches."),
  role: roleSchema,
  protocol: compatProtocolSchema.optional().describe("Defaults to `gcs`."),
  label: z.string().max(200).optional(),
}).describe("`role` is `viewer` or `editor`: a credential acts on assets only, so `admin` and `owner` are refused with 400."));

export const compatKeyFileSchema = component("CompatKeyFile", z.object({
  type: z.literal("service_account"),
  project_id: z.string(),
  private_key_id: z.string(),
  private_key: z.string(),
  client_email: z.string(),
  client_id: z.string(),
  token_uri: z.string(),
}).describe("A Google service-account key file. Returned once; Serve keeps only the public key."));

export const compatAccessKeySchema = component("CompatAccessKey", z.object({
  accessKeyId: z.string(),
  secretAccessKey: z.string(),
  endpoint: z.string().describe("Use it with path-style addressing."),
  region: z.string(),
  bucket: z.string(),
}).describe("An S3 access key. The secret is returned once; Serve keeps it encrypted."));

export const issuedCompatCredentialSchema = component("IssuedCompatCredential", z.union([compatKeyFileSchema, compatAccessKeySchema])
  .describe("A key file for `gcs`, an access key for `s3`."));

export const compatCredentialSchema = component("CompatCredential", z.object({
  id: z.string(),
  projectId: z.string(),
  bucket: z.string(),
  role: roleValueSchema,
  protocol: responseEnum(compatProtocolSchema, "CompatProtocolValue"),
  clientEmail: z.string().nullable().describe("The service account of a `gcs` credential; null for an `s3` one."),
  label: z.string().nullable(),
  createdBy: z.string(),
  createdAt: int64Schema,
  revokedAt: int64Schema.nullable(),
}));

export const compatCredentialListSchema = component("CompatCredentialList", z.object({
  credentials: z.array(compatCredentialSchema),
}));

export const compatBucketParamSchema = z.object({ id: z.string(), bucket: z.string() });
export const compatCredentialParamSchema = z.object({ id: z.string(), credentialId: z.string() });

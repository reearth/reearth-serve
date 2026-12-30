import { z } from "zod";

// --- Filename ---

// A filename becomes the last segment of an object key (`assets/<id>/<name>`).
// Separators or dot segments would let it address another asset's key, since
// URL resolution collapses `../` before a presigned URL is signed.
export function isSafeFilename(name: string): boolean {
  return name.length > 0 && name.length <= 255 &&
    name !== "." && name !== ".." &&
    !/[/\\\u0000-\u001f\u007f]/.test(name);
}

export const filenameSchema = z.string().refine(isSafeFilename, "Invalid filename");

// --- OpenAPI component names ---
//
// `component()` tags a schema with `.meta({ ref })`, which makes hono-openapi
// emit it as a named entry in `components.schemas` and `$ref` it, so generated
// clients (e.g. oapi-codegen in an external client) get `Asset` instead of
// `PostApiV1Assets201JSONResponseBodyAsset`. The ref is not inherited by
// `.extend()`, so derived shapes stay inline.
//
// It also records the schema in `openApiComponentSchemas`. core/openapi.ts builds
// `components.schemas` from that list rather than relying on hono-openapi to
// collect them from the routes: hono-openapi resolves route schemas in place,
// so a route that was already resolved (e.g. a module Vite did not reload)
// contributes its $refs but no components.

export const openApiComponentSchemas: z.ZodType[] = [];

export function component<T extends z.ZodType>(ref: string, schema: T, meta: Record<string, unknown> = {}): T {
  const named = schema.meta({ ...meta, ref });
  openApiComponentSchemas.push(named);
  return named;
}

/**
 * A named request enum. `x-enum-varnames` prefixes each Go constant with the
 * type name (`RoleOwner`, `ContentEncodingGzip`); oapi-codegen otherwise emits
 * bare `Owner` / `Pending` constants unless two enums happen to collide.
 */
export function enumComponent<T extends z.ZodEnum>(ref: string, schema: T): T {
  const varnames = schema.options.map((value) =>
    ref + String(value).split(/[^A-Za-z0-9]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(""),
  );
  return component(ref, schema, { "x-enum-varnames": varnames });
}

// Only the document accepts future values. The server still checks the same Zod enum.
export function responseEnum<T extends z.ZodEnum>(schema: T, ref?: string): T {
  const requestRef = schema.meta()?.ref;
  if (requestRef && (!ref || ref === requestRef)) throw new Error("A response enum needs a distinct component name");
  const open = schema.meta({ enum: undefined, "x-enum-varnames": undefined, "x-extensible-enum": schema.options });
  return ref ? component(ref, open) : open;
}

// --- Enums ---

export const assetTypeSchema = responseEnum(z.enum(["file", "archive"]), "AssetType");
export const assetStatusSchema = responseEnum(z.enum(["pending", "ready", "extracting", "failed"]), "AssetStatus");
export const archiveFormatSchema = responseEnum(z.enum(["zip", "tar", "tar.gz", "tar.bz2", "tar.xz", "tar.zst", "7z"]), "ArchiveFormat");
export const failureClassSchema = responseEnum(z.enum(["missing-feature", "slower-reads", "rejected-version"]), "FailureClass");
/**
 * How an asset's files are guarded (ADR-013 B7, ADR-014 §1).
 *
 * ADR-013 B7 writes the field as `hosting.access`; ADR-014 §1 declares the flat
 * `access` field canonical and the two the same thing. The flat name is the one
 * implemented: protection is a property of the asset, not of hosting.
 * `restricted` is ADR-014's member-only mode.
 */
export const assetAccessSchema = enumComponent("AssetAccess", z.enum(["public", "password", "restricted"]));
/**
 * Whether a version's `sha256` has been confirmed over the stored bytes
 * (ADR-017 §1). Absent on versions stored before ADR-017 until the backfill
 * (P4) hashes them.
 *
 * - `verified` — the store or Serve hashed the stored bytes and they match.
 * - `pending` — the bytes are in place and servable, the hash is not yet
 *   confirmed (presigned uploads the store did not vouch for; `sha256` is the
 *   declared hash, or absent when none was declared). An
 *   `integrity-verification` job settles it (ADR-017 §2).
 * - `failed` — a declared hash did not match. Reserved: such an upload is
 *   deleted outright, so no row is ever served with this value today.
 */
export const integritySchema = responseEnum(z.enum(["verified", "pending", "failed"]), "Integrity");
/**
 * What a job does.
 *
 * - `archive-extraction` — unpacks an archive upload into its files (ADR-001).
 * - `integrity-verification` — streams a presigned upload once and confirms its
 *   SHA-256 (ADR-017 §2). Its failure class is "rejected version" (ADR-018
 *   §6): a mismatch deletes the upload, which is final and not retried.
 * - `integrity-backfill` — hashes an asset or version stored before ADR-017
 *   and records the result as `verified` (ADR-017 P4). Nothing was declared,
 *   so there is nothing to reject: a failure leaves the row as it was.
 */
export const jobTypeSchema = responseEnum(z.enum(["archive-extraction", "integrity-verification", "integrity-backfill"]), "JobType");
export const jobStatusSchema = z.enum(["pending", "running", "completed", "failed"]);

// Upload request headers (`Content-Encoding`, `X-Skip-Extraction`). Named so
// the header parameters of both direct-upload routes share one type
// (oapi-codegen only reuses a parameter's type when its schema is a $ref).
export const contentEncodingHeaderSchema = enumComponent("ContentEncoding", z.enum(["gzip"]));
export const skipExtractionHeaderSchema = enumComponent("XSkipExtraction", z.enum(["true"]));
/**
 * The encoding a client states it will upload in an upload session
 * (ADR-017 P5). `gzip`: the client gzips the file and the declared `sha256` is
 * of the gzipped bytes. `identity`: the bytes are sent as they are. Omitted,
 * the server decides by file name and size, as before.
 */
export const uploadEncodingSchema = enumComponent("UploadEncoding", z.enum(["gzip", "identity"]));

/**
 * A machine-readable reason on an error response, for the errors a client
 * acts on differently (ADR-017 P5). The detail is for people and may change.
 *
 * - `checksum_mismatch` (422) — the declared SHA-256 does not match the bytes;
 *   nothing was stored. An empty body with a declared hash other than the
 *   hash of zero bytes gets this too: there is no hash-only upload. Labelled
 *   gzip, an empty body answers 400 instead.
 * - `upload_under_verification` (409) — a new version while the asset's
 *   declared first upload is still `integrity: pending`. Retry once the
 *   asset's `integrity` is `verified`; if the asset is gone, the first upload
 *   was rejected.
 * - `verification_stopped` (409): the same, but the verification has run out
 *   of retries. Retry the job that `detail` names; waiting does not help.
 * - `blob_unavailable` (409) — a direct upload could not be stored because of
 *   a concurrent change on the server; nothing was stored. Retry at once.
 *
 * Nothing in the published API depends on a duplicate: whether the workspace
 * already stores the bytes never changes a response (ADR-017 §4). The
 * `blob_claimed` code that P5 briefly defined is gone; it was never released.
 */
export const errorCodeSchema = responseEnum(z.enum([
  "checksum_mismatch", "upload_under_verification", "verification_stopped", "blob_unavailable",
]), "ErrorCode");

// --- Role ---

export const roleSchema = enumComponent("Role", z.enum(["owner", "admin", "editor", "viewer"]));
export const roleValueSchema = responseEnum(roleSchema, "RoleValue");

// The format guides client generation. Requests still apply their own integer and range checks.
export const int64Schema = z.number().meta({ type: "integer", format: "int64" });

// --- Workspace ---

const directoryTimestamp = int64Schema.optional().describe("Milliseconds since the epoch. Absent when an external directory keeps no timestamp.");

export const workspaceSchema = component("Workspace", z.object({
  id: z.string(),
  name: z.string(),
  createdAt: directoryTimestamp,
  updatedAt: directoryTimestamp,
}));

export const createWorkspaceBodySchema = component("CreateWorkspaceRequest", z.strictObject({
  name: z.string().min(1).max(100),
}));

// --- Member ---

export const memberSchema = component("Member", z.object({
  workspaceId: z.string(),
  userId: z.string(),
  role: roleValueSchema,
  createdAt: directoryTimestamp,
  updatedAt: directoryTimestamp,
}));

export const MAX_ID_LENGTH = 255;

export const addMemberBodySchema = component("AddMemberRequest", z.strictObject({
  userId: z.string().max(MAX_ID_LENGTH),
  role: roleSchema,
}));

export const updateMemberBodySchema = component("UpdateMemberRoleRequest", z.strictObject({
  role: roleSchema,
}));

// --- Project ---

export const projectSchema = component("Project", z.object({
  id: z.string(),
  name: z.string(),
  createdAt: int64Schema,
  updatedAt: int64Schema,
  ownerId: z.string(),
  workspaceId: z.string().optional(),
}));

export const createProjectBodySchema = component("CreateProjectRequest", z.strictObject({
  name: z.string().min(1).max(100),
  workspaceId: z.string().optional(),
}));

// --- Storage usage (ADR-004) ---

export const storageUsageSchema = component("StorageUsage", z.object({
  totalSize: int64Schema.describe("Bytes of the uploaded files, every version included. Extracted files and thumbnails are not counted."),
  assetCount: int64Schema,
  updatedAt: int64Schema,
}));

// --- Site hosting rules (ADR-013 C3) ---

/**
 * One block of `_headers`: a path pattern and the headers it adds. Header
 * names are lowercased at parse time; values are verbatim.
 */
export const siteHeaderRuleSchema = z.object({
  pattern: z.string(),
  headers: z.record(z.string(), z.string()),
});

/** One line of `_redirects`. `status` 200 is a rewrite, not a redirect. */
export const siteRedirectRuleSchema = z.object({
  from: z.string(),
  to: z.string(),
  status: z.number().meta({ type: "integer" }),
  /** `!` in the file: apply even when `from` exists as a file. */
  force: z.boolean(),
});

/**
 * The parsed contents of an archive's `_headers` and `_redirects`, stored as
 * system metadata on the version, or on the asset of a first upload (ADR-013 C3).
 *
 * System metadata, never `userMeta`: a caller that PATCHed its own metadata
 * would otherwise silently delete the site's routing. `warnings` is why a rule
 * the author wrote is not in the list, and is the whole reason this is visible
 * in the API at all.
 */
export const siteHostingSchema = z.object({
  headers: z.array(siteHeaderRuleSchema),
  redirects: z.array(siteRedirectRuleSchema),
  warnings: z.array(z.string()),
});

const directorySpanSchema = z.object({ offset: int64Schema, size: int64Schema });
/**
 * `skipped` says why no index was built: the central directory fits the 1 MiB
 * tail read (`small`), or it is above the build threshold (`too-large`). An
 * absent `container` means finalisation did not run or failed.
 *
 * Any other archive format has `format`, once the extractor has indexed it:
 * how its entries are read, which for `pack` is from a repacked copy.
 */
export const containerSchema = component("Container", z.union([
  z.object({ index: z.string(), directory: directorySpanSchema, rootPrefix: z.string() }),
  z.object({
    index: z.string(),
    format: responseEnum(z.enum(["tar", "tar.gz", "pack"])),
    pack: z.string().optional(),
    entryCount: int64Schema,
    rootPrefix: z.string(),
  }),
  z.object({ skipped: responseEnum(z.enum(["small", "too-large"])), directory: directorySpanSchema, rootPrefix: z.string() }),
]));

export const thumbnailSizeSchema = responseEnum(z.enum(["xs", "sm", "md", "lg"]), "ThumbnailSize");

/** The WebP thumbnails that exist. Absent until they are first generated; read-only. */
export const thumbnailsSchema = component("Thumbnails", z.object({
  generatedAt: int64Schema,
  sizes: z.array(thumbnailSizeSchema),
}));

// --- Asset ---

export const assetVersionSchema = component("AssetVersion", z.object({
  id: z.string(),
  assetId: z.string(),
  version: int64Schema,
  filename: z.string(),
  contentType: z.string(),
  size: int64Schema,
  createdAt: int64Schema,
  contentEncoding: z.string().optional(),
  originalSize: int64Schema.optional(),
  type: assetTypeSchema.optional(),
  status: assetStatusSchema.optional(),
  archiveFormat: archiveFormatSchema.optional(),
  fileCount: int64Schema.optional(),
  extractedSize: int64Schema.optional(),
  jobId: z.string().optional(),
  /**
   * SHA-256 of the stored bytes, lowercase hex (ADR-017 §1) — after the
   * client's gzip when the object is stored gzip. Absent on objects stored
   * before ADR-017.
   */
  sha256: z.string().optional(),
  integrity: integritySchema.optional(),
  userMeta: z.record(z.string(), z.unknown()).optional(),
  /**
   * `_headers` / `_redirects`, parsed when a zip is uploaded and when an
   * extraction completes (ADR-013 C3).
   * Read-only system metadata — it lives in the version's `meta` column, which
   * is exactly what ADR-005's system/user split reserves for fields serve owns.
   */
  hosting: siteHostingSchema.optional(),
  container: containerSchema.optional(),
  thumbnails: thumbnailsSchema.optional(),
}));

export const assetMetadataSchema = component("Asset", z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  size: int64Schema,
  createdAt: int64Schema,
  expiresAt: int64Schema.positive().optional().describe("Unix time in milliseconds. Positive fractions are rounded up. The displayed time is capped at 9007199254740991. Omitted when the asset never expires."),
  contentEncoding: z.string().optional(),
  originalSize: int64Schema.optional(),
  type: assetTypeSchema.optional(),
  status: assetStatusSchema.optional(),
  archiveFormat: archiveFormatSchema.optional(),
  fileCount: int64Schema.optional(),
  extractedSize: int64Schema.optional(),
  jobId: z.string().optional(),
  /**
   * SHA-256 of the stored bytes, lowercase hex (ADR-017 §1) — after the
   * client's gzip when the object is stored gzip. Absent on objects stored
   * before ADR-017. On the asset it describes the first upload, which has
   * no version row; each version carries its own.
   */
  sha256: z.string().optional(),
  integrity: integritySchema.optional(),
  projectId: z.string().optional(),
  activeVersionId: z.string().optional(),
  description: z.string().optional(),
  userMeta: z.record(z.string(), z.unknown()).optional(),
  currentVersion: assetVersionSchema.optional(),
  versionCount: int64Schema.optional(),
  /**
   * Access mode (ADR-013 B7). Visible to the caller because it changes how the
   * asset is consumed — a protected asset needs a credentialed fetch. The
   * password hash, its salt and its version are never exposed.
   */
  access: responseEnum(assetAccessSchema, "AssetAccessValue").optional(),
  /**
   * SPA fallback (ADR-013 C1). When true, a miss inside the extracted archive
   * that does not look like a request for an asset file is answered with the
   * root `index.html` at status 200. Off by default — a tile viewer needs its
   * 404s.
   *
   * A flat system field, like `access`: ADR-013 C1 proposed
   * `userMeta.hosting.spa`, but `userMeta` is caller-owned and a client that
   * PATCHes the whole object would silently turn the flag off.
   */
  spa: z.boolean().optional(),
  /**
   * `_headers` / `_redirects` for an archive that has no version row
   * (ADR-013 C3). A first upload has no row but the asset's, so its rules live here. When
   * a later version carries rules, the version's win.
   */
  hosting: siteHostingSchema.optional(),
  container: containerSchema.optional(),
  thumbnails: thumbnailsSchema.optional(),
}));

export const assetUploadResultSchema = component("AssetUploadResponse", z.object({
  asset: assetMetadataSchema,
  url: z.string(),
  // Site host of an archive asset (ADR-013 B1). Present only when the
  // deployment has SITE_HOST_SUFFIX configured and the asset is an archive.
  siteUrl: z.string().optional(),
}));

// --- Site hosts (ADR-013 B2) ---

export const siteHostKindSchema = enumComponent("SiteHostKind", z.enum(["subdomain", "custom"]));

/** Whether a custom domain is serving TLS yet (ADR-013 B5). */
export const certificateStatusSchema = z.enum(["pending", "active"]);

/**
 * A row of `site_hosts` as the API shows it: the columns a caller can act on,
 * plus the URL the site is served from. `createdBy` and the verification token
 * stay internal — the token is only ever handed back inside the `verification`
 * instructions of the row's own responses.
 */
export const siteHostSchema = component("SiteHost", z.object({
  hostname: z.string(),
  /** Null once the name has been released and is living out its cooldown. */
  assetId: z.string().nullable(),
  projectId: z.string(),
  kind: responseEnum(siteHostKindSchema, "SiteHostKindValue"),
  /** Whether `v{n}--` / `latest--` hosts resolve (ADR-013 B4). */
  previews: z.boolean(),
  /**
   * Whether those hosts may show the first upload, version 0 (ADR-005). False
   * where previews were turned on before version 0 existed; turning them on
   * again sets it.
   */
  previewsOriginal: z.boolean().optional(),
  /**
   * When the TXT check passed (ADR-013 B5). Always null on `subdomain` rows —
   * there is nothing to verify about a name under our own suffix — and null on
   * a `custom` row that does not resolve yet.
   */
  verifiedAt: int64Schema.nullable().optional(),
  /** The provisioner's last word on the certificate (ADR-013 B5). */
  certificateStatus: z.string().meta({ "x-extensible-enum": certificateStatusSchema.options }).nullable().optional(),
  disabledAt: int64Schema.nullable().optional(),
  releasedAt: int64Schema.nullable().optional(),
  createdAt: int64Schema,
  url: z.string(),
}));

/**
 * What a customer must publish for a custom domain (ADR-013 B5): one TXT
 * record proving they own it, and the CNAME that points it at us. Returned
 * with the row while it is unverified, and by the claim itself.
 */
export const siteHostVerificationSchema = z.object({
  verification: z.object({
    /** `_reearth-serve-verify.<hostname>` */
    record: z.string(),
    type: z.literal("TXT"),
    /** `reearth-serve-verify=<token>` */
    value: z.string(),
  }),
  cname: z.object({ target: z.string() }),
});

export const claimSiteHostBodySchema = component("ClaimSiteHostRequest", z.strictObject({
  /**
   * For `subdomain`: the bare label (`flood-map`) or the full host.
   * For `custom`: the whole hostname the customer owns (`map.city.example.jp`).
   */
  hostname: z.string(),
  kind: siteHostKindSchema.optional(),
}));

/**
 * `PATCH …/hosts/:hostname` (ADR-013 B6): the two switches a claimed name has.
 *
 * - `disabled` — B3's publish state. True takes the site down (`503`, name
 *   held); false brings it back.
 * - `previews` — B4's `v{n}--` / `latest--` hosts, off by default.
 *
 * Both are optional, but an empty body is a no-op the caller did not mean, so
 * at least one must be present.
 */
export const updateSiteHostBodySchema = component("UpdateSiteHostRequest", z.strictObject({
  disabled: z.boolean().optional(),
  previews: z.boolean().optional(),
}).refine(
  (body) => body.disabled !== undefined || body.previews !== undefined,
  { message: "at least one of disabled or previews is required" },
));

// --- Upload session ---

export const presignedUploadResultSchema = component("PresignedUploadSession", z.object({
  uploadId: z.string(),
  url: z.string(),
  method: z.literal("PUT"),
  headers: z.record(z.string(), z.string()).describe("Send exactly these headers on the PUT, no more and no fewer. The URL is signed for them, so a different Content-Type or Content-Encoding is refused by storage."),
  contentEncoding: z.string().optional(),
  expiresAt: int64Schema,
}));

/** One presigned URL per part; the client PUTs part `partNumber` to `url`. */
export const multipartUploadPartSchema = component("MultipartUploadPart", z.object({
  partNumber: z.number().meta({ type: "integer" }),
  url: z.string(),
}));

export const multipartUploadResultSchema = component("MultipartUploadSession", z.object({
  uploadId: z.string(),
  parts: z.array(multipartUploadPartSchema),
  contentEncoding: z.string().optional(),
  expiresAt: int64Schema,
}));

export const uploadPartSchema = component("UploadPart", z.strictObject({
  partNumber: z.number().int().min(1).max(10_000),
  etag: z.string(),
}));

// --- Job ---

const storedJobSchema = z.object({
  id: z.string(),
  assetId: z.string(),
  type: jobTypeSchema,
  status: jobStatusSchema,
  failureClass: failureClassSchema.optional(),
  createdAt: int64Schema,
  updatedAt: int64Schema,
  completedAt: int64Schema.optional(),
  startedAt: int64Schema.optional(),
  error: z.string().optional(),
  totalFiles: int64Schema.optional(),
  fileCount: int64Schema.optional(),
  failedFiles: int64Schema.optional().describe("Files of the archive that a completed extraction could not store. Absent when it stored all of them. A job that completed before this was recorded has only the `error`."),
  extractedSize: int64Schema.optional(),
  retryCount: int64Schema.optional(),
  // Progress markers captured at the last re-enqueue. The cleanup cron resets
  // retryCount when fileCount/extractedSize moved past these, so the retry
  // budget counts "died at the same point" repetitions rather than container
  // deaths (deploy rollouts would otherwise exhaust it on long extractions).
  retryFileCount: z.number().optional(),
  retryExtractedSize: z.number().optional(),
  // The container run that reported last: its start in Unix seconds, and in
  // Unix milliseconds when it reported its own end. No end when it still runs
  // or when Serve gave up on it.
  lastRun: z.object({ startedAt: int64Schema, endedAt: int64Schema.optional() }).optional(),
  restarts: int64Schema.optional().describe("How often the server has started the job over. It stops at 100. A retry by hand counts from 0 again."),
  sessionId: z.string().optional(),
  projectId: z.string().optional(),
  versionId: z.string().optional(),
});

const jobTime = int64Schema.describe("Unix time in milliseconds.");
export const jobSchema = component("Job", storedJobSchema.omit({
  sessionId: true, retryFileCount: true, retryExtractedSize: true,
}).extend({
  status: responseEnum(jobStatusSchema).describe("A `completed` job has finished. A `failed` job can restart automatically or by hand. A late report can still complete an extraction."),
  retryCount: int64Schema.optional().describe("Retry counter for the current job. Progress can reset it. It does not tell you whether a failure is final."),
  createdAt: jobTime,
  updatedAt: jobTime,
  startedAt: jobTime.optional(),
  completedAt: jobTime.optional().describe("End of a completed or failed job, in Unix milliseconds."),
  failureClass: failureClassSchema.optional().describe("Impact of the failure. Only present on failed jobs."),
  willRetry: z.boolean().optional().describe("`true` means that the server will start this failed job again by itself, usually within about ten minutes. `false` means that it does not promise to. A server that does not start jobs again by itself always answers `false`. Only present on failed jobs."),
  error: z.string().optional().describe("One short reason for failure or a count of entries omitted from a completed extraction."),
  lastRun: z.object({
    startedAt: jobTime,
    endedAt: jobTime.optional().describe("End reported by the run, in Unix milliseconds. Absent while the job is pending or running."),
  }).optional().describe("The most recent container run to report."),
}).brand<"JobResponse">());

// --- File entry (archive manifest) ---

export const fileEntrySchema = component("FileEntry", z.object({
  path: z.string(),
  size: int64Schema,
  contentType: z.string(),
  contentEncoding: z.string().optional(),
  hash: z.string().optional().describe("For a single file, `md5:<32 hex>` only when its entity tag has the form of an MD5. Tags with a part count are left out. For an extracted entry, `md5:<32 hex>` of its uncompressed bytes when available. For an entry listed in place, `crc32:<8 hex>` and the uncompressed size are used together."),
  /**
   * SHA-256 of the stored bytes and its `integrity` (ADR-017), for a single
   * file and for an extracted entry. Absent for rows stored before ADR-017 that
   * the backfill has not reached, for archives extracted before entries were
   * hashed, for an entry whose stored bytes are in doubt, and for a zip entry
   * listed in place. When `contentEncoding` is set the hash is of the encoded
   * bytes, not of what a decompressing client ends up with.
   */
  sha256: z.string().optional().describe("Recorded SHA-256 of the stored bytes. For a single file, omitted with `integrity` if the object's current tag differs from its recorded completion tag, unless the file has moved to a shared blob."),
  integrity: integritySchema.optional(),
}));

// --- Request bodies ---

// S3 multipart upload allows at most 10000 parts; bound partCount to prevent
// client-side abuse (each part triggers an HMAC-SHA256 signature on the Worker).
export const MAX_UPLOAD_PARTS = 10000;

export const MAX_CONTENT_TYPE_LENGTH = 256;

export const createUploadSessionBodySchema = component("CreateUploadSessionRequest", z.strictObject({
  filename: filenameSchema,
  contentType: z.string().max(MAX_CONTENT_TYPE_LENGTH).optional(),
  size: int64Schema.int().nonnegative(),
  partCount: int64Schema.int().positive().max(MAX_UPLOAD_PARTS).optional(),
  /**
   * Declared SHA-256 of the bytes that will be uploaded, hex (ADR-017 §1) —
   * of the stored bytes, i.e. after gzip when the session answers
   * `contentEncoding: gzip`. A single-PUT session requires it and signs it into
   * the URL as `x-amz-checksum-sha256`, which the client must send (see the
   * response's `headers`).
   */
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "sha256 must be 64 hex characters").optional(),
  /**
   * The encoding the client will upload (ADR-017 P5). When given, the server
   * stores the file with exactly that encoding and the response's
   * `contentEncoding` echoes it (`gzip`) or is absent (`identity`), so a
   * client declaring `sha256` knows which bytes it hashes without predicting
   * the server. Omitted, the server decides as before.
   */
  contentEncoding: uploadEncodingSchema.optional(),
  /**
   * Store an archive without extracting it — the session counterpart of the
   * direct upload's `X-Skip-Extraction: true` header.
   */
  skipExtraction: z.boolean().optional(),
}));

export const completeUploadBodySchema = component("CompleteUploadSessionRequest", z.strictObject({
  parts: z.array(uploadPartSchema).nullish(),
}));

export const updateJobStatusBodySchema = z.object({
  status: z.enum(["running", "completed", "failed"]),
  fileCount: z.number().optional(),
  failedFiles: z.number().optional(),
  extractedSize: z.number().optional(),
  error: z.string().optional(),
  /** `integrity-verification` jobs: the SHA-256 the verifier computed, sent with `completed`. */
  sha256: z.string().optional(),
});

// --- Asset update ---

/** ADR-013 B7: the bounds a shared site password must fall within. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

const expiryMessage = "Use a positive whole number of Unix milliseconds, or null for never.";
const userMetaPatch = z.record(z.string(), z.unknown()).nullable().optional();

export const updateAssetBodySchema = component("UpdateAssetRequest", z.strictObject({
  description: z.string().nullable().optional(),
  userMeta: userMetaPatch,
  activeVersionId: z.string().nullable().optional(),
  expiresAt: int64Schema.int(expiryMessage).positive(expiryMessage).nullable().optional(),
  /**
   * Set the access mode (ADR-013 B7, ADR-014 §1). `password` requires
   * `password`; `public` and `restricted` forbid it, so neither can be typed
   * as an accidental password change. Re-sending `password` with a new secret rotates it and
   * bumps the version, which invalidates every outstanding cookie.
   */
  access: assetAccessSchema.optional(),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH).optional(),
  /**
   * Turn the SPA fallback on or off (ADR-013 C1). Site (archive) assets in a
   * project only; turning it off is always allowed.
   */
  spa: z.boolean().optional(),
}).refine(
  (body) => body.access !== "password" || body.password !== undefined,
  { message: "access \"password\" requires a password", path: ["password"] },
).refine(
  (body) => body.password === undefined || body.access === "password",
  { message: "password is only accepted with access \"password\"", path: ["password"] },
));

// --- Version update ---

export const updateVersionBodySchema = component("UpdateVersionRequest", z.strictObject({
  userMeta: userMetaPatch,
}));

// --- Set active version ---

export const setActiveVersionBodySchema = component("SetActiveVersionRequest", z.strictObject({
  versionId: z.string().nullable(),
}));

// --- Signed URLs (ADR-014 §4) ---

export const SIGNED_URL_MIN_EXPIRES_IN = 60;
export const SIGNED_URL_MAX_EXPIRES_IN = 7 * 24 * 60 * 60;
export const SIGNED_URL_DEFAULT_EXPIRES_IN = 3600;

export const createSignedUrlBodySchema = component("CreateSignedUrlRequest", z.strictObject({
  prefix: z.string().optional().meta({
    description: "Decoded path inside the asset the token covers, never percent-encoded. One leading `/` is stripped; a `.` or `..` segment, a backslash or NUL is refused. Empty or omitted covers the whole asset",
  }),
  versionId: z.string().min(1).optional().meta({
    description: "Pin the token to this version of the asset. Must match the version ID in the URL when `id` is one",
  }),
  expiresIn: int64Schema.int().min(SIGNED_URL_MIN_EXPIRES_IN).max(SIGNED_URL_MAX_EXPIRES_IN)
    .default(SIGNED_URL_DEFAULT_EXPIRES_IN)
    .meta({ description: "Token lifetime in seconds" }),
}));

export const signedUrlSchema = component("SignedUrl", z.object({
  token: z.string().meta({ description: "Send as the `serve_token` query parameter or the `X-Serve-Token` header" }),
  expiresAt: int64Schema.meta({ description: "Unix milliseconds" }),
  urlTemplate: z.string().meta({
    description: "`<base>/files/<id>/{path}?serve_token=<token>`; `{path}` is the whole path inside the asset, each segment percent-encoded",
  }),
}));

// --- Error response ---

export const ERROR_CODES = {
  project_required: 400,
  content_length_mismatch: 400, not_gzip: 400, asset_password_protected: 400, asset_not_archive: 400, asset_without_project: 400,
  already_extracted: 409, original_deleted: 409, concurrent_change: 409, last_usable_version: 409, extraction_in_progress: 409,
  storage_capacity_exceeded: 413, declared_size_exceeded: 422,
  presigned_uploads_unavailable: 501, delivery_tokens_unavailable: 501,
  password_protection_unavailable: 501, upload_cancel_unconfirmed: 503,
  workspace_required: 400,
  project_not_empty: 409, workspace_not_empty: 409, member_exists: 409, last_owner: 409,
  managed_externally: 405, not_for_service_clients: 405,
  job_completed: 409, nothing_to_run: 409, rate_limited: 429,
  thumbnails_unavailable: 501, thumbnail_unsupported: 422, source_missing: 409, thumbnail_queue_unavailable: 503,
  limit_reached: 409, name_taken: 409,
  cursor_ahead: 400, webhooks_unavailable: 501, webhook_url_refused: 400, webhook_disabled: 409,
  host_lookup_failed: 503,
  unknown_upstream: 400, bucket_not_empty: 409, bucket_without_upstream: 409,
  project_without_workspace: 400, storage_api_unavailable: 501,
  site_hosts_unavailable: 501, name_invalid: 400, name_reserved: 400, name_released: 409,
  domain_not_verified: 409, previews_unavailable: 400, not_custom_domain: 400,
  authentication_required: 401, invalid_token: 401, unknown_account: 401, invalid_session: 401,
  permission_denied: 403, address_blocked: 403,
  asset_not_found: 404, version_not_found: 404, upload_not_found: 404, project_not_found: 404,
  workspace_not_found: 404, member_not_found: 404, job_not_found: 404, host_not_found: 404,
  webhook_not_found: 404, bucket_not_found: 404, credential_not_found: 404,
  storage_quota_exceeded: 413, authorization_unavailable: 503,
  invalid_parts: 400, checksum_mismatch: 422, upload_under_verification: 409, verification_stopped: 409, blob_unavailable: 409,
  route_not_found: 404, method_not_allowed: 405, invalid_json: 400, invalid_request: 400,
  body_incomplete: 400, body_timeout: 408, body_too_large: 413, unsupported_media_type: 415,
  server_busy: 503, internal_error: 500,
  files_not_ready: 409, files_not_readable: 409,
} as const satisfies Record<string, number>;

export const MAX_FIELD_ERRORS = 20;

const problemCodeSchema = component("ProblemCode",
  z.string().describe("Only codes listed in x-error-codes are stable. New codes can appear."),
  { "x-extensible-enum": Object.keys(ERROR_CODES) },
);

export const problemSchema = component("Problem", z.object({
  title: z.string(),
  status: z.number().int().meta({ minimum: undefined, maximum: undefined }),
  code: problemCodeSchema,
  detail: z.string(),
  errors: z.array(z.object({ field: z.string(), code: z.string(), detail: z.string() })).max(MAX_FIELD_ERRORS).optional(),
}));

export const errorResponseSchema = component("Error", z.object({
  error: z.string(),
  code: errorCodeSchema.optional(),
}));

// --- Inferred types ---

export type Role = z.infer<typeof roleSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type CreateWorkspaceBody = z.infer<typeof createWorkspaceBodySchema>;
export type Member = z.infer<typeof memberSchema>;
export type AddMemberBody = z.infer<typeof addMemberBodySchema>;
export type UpdateMemberBody = z.infer<typeof updateMemberBodySchema>;
export type Project = z.infer<typeof projectSchema>;
export type StorageUsage = z.infer<typeof storageUsageSchema>;
export type CreateProjectBody = z.infer<typeof createProjectBodySchema>;
export type AssetAccess = z.infer<typeof assetAccessSchema>;
export type CreateSignedUrlBody = z.input<typeof createSignedUrlBodySchema>;
export type SignedUrl = z.infer<typeof signedUrlSchema>;
export type SiteHeaderRule = z.infer<typeof siteHeaderRuleSchema>;
export type SiteRedirectRule = z.infer<typeof siteRedirectRuleSchema>;
export type SiteHosting = z.infer<typeof siteHostingSchema>;
export type ContainerMeta = z.infer<typeof containerSchema>;
export type AssetType = z.infer<typeof assetTypeSchema>;
export type Integrity = z.infer<typeof integritySchema>;
export type AssetStatus = z.infer<typeof assetStatusSchema>;
export type ArchiveFormat = z.infer<typeof archiveFormatSchema>;
export type FailureClass = z.infer<typeof failureClassSchema>;
export type AssetVersion = z.infer<typeof assetVersionSchema>;
export type AssetMetadata = z.infer<typeof assetMetadataSchema>;
export type AssetUploadResult = z.infer<typeof assetUploadResultSchema>;
export type PresignedUploadResult = z.infer<typeof presignedUploadResultSchema>;
export type MultipartUploadResult = z.infer<typeof multipartUploadResultSchema>;
export type UploadPart = z.infer<typeof uploadPartSchema>;
export type StoredJob = z.infer<typeof storedJobSchema>;
export type Job = z.input<typeof jobSchema>;
export type JobResponse = z.infer<typeof jobSchema>;
export type CreateUploadSessionBody = z.infer<typeof createUploadSessionBodySchema>;
export type CompleteUploadBody = z.infer<typeof completeUploadBodySchema>;
export type UpdateJobStatusBody = z.infer<typeof updateJobStatusBodySchema>;
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
export type ErrorCode = keyof typeof ERROR_CODES;
export type UploadEncoding = z.infer<typeof uploadEncodingSchema>;
export type FileEntry = z.infer<typeof fileEntrySchema>;
export type UpdateAssetBody = z.infer<typeof updateAssetBodySchema>;
export type SiteHostKind = z.infer<typeof siteHostKindSchema>;
export type SiteHost = z.infer<typeof siteHostSchema>;
export type CertificateStatus = z.infer<typeof certificateStatusSchema>;
export type SiteHostVerification = z.infer<typeof siteHostVerificationSchema>;
export type ClaimSiteHostBody = z.infer<typeof claimSiteHostBodySchema>;
export type UpdateSiteHostBody = z.infer<typeof updateSiteHostBodySchema>;
export type UpdateVersionBody = z.infer<typeof updateVersionBodySchema>;
export type SetActiveVersionBody = z.infer<typeof setActiveVersionBodySchema>;

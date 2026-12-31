import type { Hono } from "hono";
import { generateSpecs, resolver, type DescribeRouteOptions, type GenerateSpecOptions } from "hono-openapi";
import type { z } from "zod";
import { declareMiddlewareErrors, publishedTexts } from "./openapi-middleware";
import type { AppEnv } from "./types";
import { ERROR_CODES, problemSchema, contentEncodingHeaderSchema, openApiComponentSchemas, skipExtractionHeaderSchema } from "../shared/api";
import { compatBucketParamSchema } from "../shared/compat";
import { webhookParamSchema } from "../shared/webhooks";
import {
  idParamSchema, projectListQuerySchema, scopedListQuerySchema, siteHostParamSchema, versionParamSchema,
  workspaceMemberParamSchema,
} from "../shared/openapi";

// OpenAPI building blocks for the route handlers' `describeRoute`, and the
// document builder. Handlers import from here, never the other way round.

type ParameterSpec = NonNullable<DescribeRouteOptions["parameters"]>[number];
type ResponseSpec = NonNullable<DescribeRouteOptions["responses"]>[string];

/** `$ref` to the `components.schemas` entry of a schema named with `component()`. */
export function schemaRef(schema: z.ZodType): { $ref: string } {
  const ref = (schema.meta() as { ref?: unknown } | undefined)?.ref;
  if (typeof ref !== "string") throw new Error("OpenAPI: schemaRef() needs a schema named with component()");
  return { $ref: `#/components/schemas/${ref}` };
}

/** JSON response with a (named) schema and optional media-type examples. */
export function jsonResponse(
  description: string,
  schema: Parameters<typeof resolver>[0],
  examples?: Record<string, { summary?: string; description?: string; value: unknown }>,
): ResponseSpec {
  return { description, content: { "application/json": { schema: resolver(schema), ...(examples ? { examples } : {}) } } };
}

/** JSON `Problem` response. Identical ones are swapped for a `components.responses` entry. */
export function jsonError(description: string): ResponseSpec {
  return { description, content: { "application/problem+json": { schema: resolver(problemSchema) } } };
}

// --- Upload headers ---
//
// Read identically by the direct-upload routes (`POST /api/v1/assets`,
// `POST /api/v1/assets/{id}`). Published under `components.parameters` like
// the path and query parameters below.

/**
 * The header `resolveUploadProject` (core/asset/handler/shared.ts) reads.
 * Optional in the spec because anonymous uploads don't send it; routes using
 * it must also declare the 400 / 404 it produces.
 */
export const projectIdHeaderParam: ParameterSpec = {
  name: "X-Project-Id",
  in: "header",
  required: false,
  schema: { type: "string" },
  description:
    "Project to upload into. Required for authenticated callers (missing → 400, unknown or inaccessible project → 404 \"Project not found\"). Ignored for anonymous (demo-mode) callers.",
};

export const filenameHeaderParam: ParameterSpec = {
  name: "X-Filename",
  in: "header",
  required: true,
  schema: { type: "string" },
  description: "Percent-encoded UTF-8 filename. Encode spaces as %20 and literal percent signs as %25. The server decodes once and validates the resulting filename.",
  example: "%E6%9D%B1%E4%BA%AC.txt",
};

export const contentLengthHeaderParam: ParameterSpec = {
  name: "Content-Length",
  in: "header",
  required: true,
  schema: { type: "integer", format: "int64" },
  description: "File size in bytes. 0 (or no body) only with `X-Content-SHA256`, which must then be the SHA-256 of zero bytes (an empty file); any other hash answers 422. With `Content-Encoding: gzip` it answers 400, because an empty body is not gzip data.",
};

export const contentEncodingHeaderParam: ParameterSpec = {
  name: "Content-Encoding",
  in: "header",
  required: false,
  schema: schemaRef(contentEncodingHeaderSchema),
  description: "Encoding of the bytes sent, in upper or lower case. `gzip` requires gzip data. `identity`, an empty value or no header means that the bytes have no content encoding. Any other value, including a list, answers 415.",
};

export const originalSizeHeaderParam: ParameterSpec = {
  name: "X-Original-Size",
  in: "header",
  required: false,
  schema: { type: "integer", format: "int64", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  description: "Original uncompressed size, written only with digits. It is used only with Content-Encoding: gzip but always checked. An empty value counts as no header. Any other value answers 400. Without it, or when gzip cannot hold that much in the uploaded bytes, a Range request for the file is answered with the whole file",
};

export const skipExtractionHeaderParam: ParameterSpec = {
  name: "X-Skip-Extraction",
  in: "header",
  required: false,
  schema: schemaRef(skipExtractionHeaderSchema),
  description: "Skip archive extraction",
};

/**
 * Declared SHA-256 of the body (ADR-017 §1), read by both direct-upload routes.
 * Of the bytes sent — after gzip when the upload is `Content-Encoding: gzip`.
 */
export const contentSha256HeaderParam: ParameterSpec = {
  name: "X-Content-SHA256",
  in: "header",
  required: false,
  schema: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
  description:
    "SHA-256 of the request body, 64 hex characters (case-insensitive; stored lowercase). The store verifies the body against it and writes nothing on a mismatch (422). Malformed → 400. Without it Serve hashes the body itself; either way the result is recorded as the asset's or version's `sha256` with `integrity: verified`. An empty body is checked against it like any other (422 unless it is the SHA-256 of zero bytes, which stores an empty file; 400 with `Content-Encoding: gzip`); there is no hash-only upload. Whether the workspace already stores the bytes never changes the response.",
};

/** Response headers of the operations that call `startSession` (core/session/middleware.ts). */
export const startedSessionHeaders = {
  "X-Session-Id": {
    description: "ID of the anonymous session that this request started. Absent when the caller is authenticated or sent the ID of an existing session. The ID is a credential. Keep it secret, and send it in the X-Session-Id request header to read, change or delete what the session owns.",
    required: false,
    schema: { type: "string" as const },
  },
};

export const uploadCapacityDescription =
  "The server has insufficient storage space (`storage_capacity_exceeded`), or the upload exceeds a project, workspace or anonymous storage quota (`storage_quota_exceeded`).";

export const unsupportedContentEncodingDescription = "Content-Encoding is neither `gzip` nor `identity` (`unsupported_media_type`)";

// --- Shared parameters and responses ---
//
// Generated clients get one type per shared parameter / response instead of a
// copy per operation. Neither needs per-route wiring: buildSpec() swaps every
// inline parameter or response identical to a shared one for its `$ref`, so
// routes keep writing `idParamSchema` validators and `jsonError("…")`.

/**
 * Shared responses are keyed by component name. Each route uses `jsonError`
 * with the matching description.
 */
const sharedErrorResponses = {
  BadRequest: "Bad request",
  UnsupportedMediaType: "The request body must be JSON (`unsupported_media_type`)",
  UnsupportedContentEncoding: unsupportedContentEncodingDescription,
  Unauthorized: "Authentication required",
  UploadUnauthorized: "Anonymous upload disabled, or invalid token / session ID",
  Forbidden: "Forbidden",
  NotFound: "Not found",
  AssetNotFound: "Asset not found",
  AssetOrHostNotFound: "Asset or host not found",
  AssetOrVersionNotFound: "Asset or version not found",
  UploadSessionNotFound: "Upload session not found, or the caller may not complete it",
  JobNotFound: "Job not found",
  MemberNotFound: "Workspace or member not found",
  MembershipChanged: "The last owner must remain, or the membership changed meanwhile",
  ProjectNotFound: "Project not found",
  ProjectOrBucketNotFound: "Project or bucket not found",
  WorkspaceNotFound: "Workspace not found",
  ScopeNotAccessible: "Scope not accessible",
  StorageCapacityExceeded: uploadCapacityDescription,
  ChecksumMismatch: "Declared SHA-256 does not match the uploaded bytes; nothing was stored",
  MembersManagedExternally: "Members are managed by an external directory, or the caller is a service client",
  WorkspacesManagedExternally: "Workspaces are managed by an external directory, or the caller is a service client",
  ProjectOrWebhookNotFound: "Project or webhook not found",
  VerificationLimit: "Too many verification attempts. Retry-After gives the wait in seconds.",
  WebhookDisabled: "The webhook is disabled",
  WebhookManualLimit: "More than 100 test and replay deliveries in the project within a minute",
  WebhookChangeUnavailable: "The server is busy, access could not be checked, or the host of a given url could not be looked up. The code says which",
  WebhooksNotConfigured: "Webhooks are not configured on this server",
} satisfies Record<string, string>;

const OPENAPI_DOCUMENTATION: GenerateSpecOptions["documentation"] = {
  info: {
    title: "Serve API",
    version: "1.0.0",
    description: "Spatial Data Delivery API. Except for health and documentation, /api/v1 rejects unknown query parameters and rejects If-Match and Idempotency-Key on writes with 400 invalid_request. " +
      "Response fields marked with x-extensible-enum can gain new values, so clients must accept values they do not recognize. " +
      "For lists other than events, pass each returned cursor with the same filters until a response omits it. " +
      "Follow this rule even for lists that fit on one page today. Rows added or deleted between requests may appear or be missing.",
  },
  servers: [{ url: "/" }],
  tags: [
    { name: "Assets", description: "Asset upload, metadata, and management" },
    { name: "Versions", description: "Asset versions: upload, list, update, and choose the active one" },
    { name: "Jobs", description: "Background job tracking" },
    { name: "Projects", description: "Project management" },
    { name: "Workspaces", description: "Workspace and member management" },
    { name: "Webhooks", description: "Signed delivery of project events to HTTPS endpoints" },
    { name: "Auth", description: "Authentication and user info" },
    { name: "Files", description: "Public file delivery (permalink URLs)" },
    { name: "System", description: "Service health" },
  ],
  components: {
    // `schemas`, `parameters`, and `responses` are added per generation in
    // buildSpec().
    // Read by authMiddleware / sessionMiddleware on every non-internal
    // route. Asset and job routes allow anonymous sessions. Operations
    // requiring sign-in override the default, as do health and file delivery.
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "OIDC access token. Invalid or expired token → 401. Without it the caller is anonymous (demo mode).",
      },
      sessionId: {
        type: "apiKey",
        in: "header",
        name: "X-Session-Id",
        description: "Anonymous (demo-mode) session. Malformed ID → 401; unknown ID → no session. An anonymous upload without a session starts one and returns it in the X-Session-Id response header; send that ID to read, change or delete what it owns. Ignored when bearerAuth is present.",
      },
      // Delivery tokens (ADR-014 §4), read by `/files` on restricted assets only.
      serveTokenQuery: {
        type: "apiKey",
        in: "query",
        name: "serve_token",
        description: "Delivery token from `POST /api/v1/assets/{id}/signed-urls`. Needs no preflight; stripped from the query before any other use.",
      },
      serveTokenHeader: {
        type: "apiKey",
        in: "header",
        name: "X-Serve-Token",
        description: "Delivery token from `POST /api/v1/assets/{id}/signed-urls`, kept out of URLs and logs.",
      },
    },
  },
  security: [{ bearerAuth: [] }, { sessionId: [] }, {}],
};

/**
 * Generate the OpenAPI document. Not cached here: core/app.ts caches it.
 *
 * hono-openapi converts each route's `resolver()` schemas in place on the
 * module-level routers, and only collects `components.schemas` from schemas
 * it converts itself. Any route resolved before — by an earlier generation,
 * or in a module Vite's HMR did not reload — keeps its `$ref`s but adds no
 * components, so the document loses e.g. `Project` while still pointing at
 * it. The named schemas are therefore converted here from
 * `openApiComponentSchemas`, independently of route state.
 */
export async function buildSpec(app: Hono<AppEnv>): ReturnType<typeof generateSpecs> {
  const schemas: Record<string, unknown> = {};
  for (const schema of openApiComponentSchemas) {
    const { components } = await resolver(schema).toOpenAPISchema();
    Object.assign(schemas, components?.schemas);
  }
  const parameters = await sharedParameters();

  // Fresh objects each time: generateSpecs merges route components into
  // `documentation.components` in place.
  const components = OPENAPI_DOCUMENTATION?.components ?? {};
  const documentation = {
    ...OPENAPI_DOCUMENTATION,
    components: {
      ...components,
      schemas: { ...components.schemas, ...schemas },
      parameters: { ...components.parameters, ...parameters },
      responses: { ...components.responses, ...sharedResponses({ ...sharedErrorResponses, ...publishedTexts }) },
    },
  } as GenerateSpecOptions["documentation"];

  const spec = await generateSpecs(app, { documentation });
  refShared(spec, "parameters", parameters);
  refShared(spec, "responses", sharedResponses(sharedErrorResponses));
  declareMiddlewareErrors(spec);
  return Object.assign(spec, { "x-error-codes": ERROR_CODES });
}

type Parameter = { $ref?: string; in?: string; name?: string; [key: string]: unknown };

/**
 * `components.parameters`, keyed by component name. The path and query ones
 * are derived from the zod schemas the routes validate with, so they match
 * what hono-openapi generates for each route and cannot drift from it.
 * Query filters are named `…Filter` and headers `…Header`, so no component
 * collides with a path parameter or schema of the same name.
 */
async function sharedParameters(): Promise<Record<string, Parameter>> {
  return {
    ...await parametersFrom("path", idParamSchema, { id: "Id" }),
    ...await parametersFrom("path", versionParamSchema, { versionId: "VersionId" }),
    ...await parametersFrom("path", workspaceMemberParamSchema, { userId: "UserId" }),
    ...await parametersFrom("path", siteHostParamSchema, { hostname: "Hostname" }),
    ...await parametersFrom("path", compatBucketParamSchema, { bucket: "Bucket" }),
    ...await parametersFrom("path", webhookParamSchema, { webhookId: "WebhookId" }),
    ...await parametersFrom("query", scopedListQuerySchema, {
      limit: "Limit", cursor: "Cursor", workspaceId: "WorkspaceFilter", projectId: "ProjectFilter",
    }),
    ...await parametersFrom("query", projectListQuerySchema, { limit: "ProjectLimit" }),
    // Named `…Header` so they don't collide with the `ContentEncoding` /
    // `XSkipExtraction` schemas: oapi-codegen emits a Go type for each.
    ProjectIdHeader: projectIdHeaderParam,
    FilenameHeader: filenameHeaderParam,
    ContentLengthHeader: contentLengthHeaderParam,
    ContentEncodingHeader: contentEncodingHeaderParam,
    OriginalSizeHeader: originalSizeHeaderParam,
    SkipExtractionHeader: skipExtractionHeaderParam,
    ContentSha256Header: contentSha256HeaderParam,
  } as Record<string, Parameter>;
}

/** `components.responses`, in the shape hono-openapi emits `jsonError()` in. */
function sharedResponses(texts: Record<string, string>): Record<string, unknown> {
  const content = { "application/problem+json": { schema: schemaRef(problemSchema) } };
  return Object.fromEntries(
    Object.entries(texts).map(([name, description]) => [name, { description, content }]),
  );
}

/** Mirrors hono-openapi's own parameter generation for a validator target. */
async function parametersFrom(
  location: "path" | "query",
  schema: Parameters<typeof resolver>[0],
  names: Record<string, string>,
): Promise<Record<string, Parameter>> {
  const { schema: json } = await resolver(schema).toOpenAPISchema() as {
    schema: { properties?: Record<string, { description?: string }>; required?: string[] };
  };
  const out: Record<string, Parameter> = {};
  for (const [name, component] of Object.entries(names)) {
    const prop = json.properties?.[name];
    if (!prop) throw new Error(`OpenAPI: ${location} schema has no "${name}" for ${component}`);
    const { description, ...propSchema } = prop;
    out[component] = {
      in: location,
      name,
      schema: propSchema,
      ...(json.required?.includes(name) ? { required: true } : {}),
      ...(description ? { description } : {}),
    };
  }
  return out;
}

/** Key-order-independent JSON, for comparing parameter objects. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type Spec = Awaited<ReturnType<typeof generateSpecs>>;

/**
 * Replace every inline parameter / response identical to a shared one with its
 * `$ref`. One that differs (e.g. its own description) stays inline.
 */
function refShared(spec: Spec, kind: "parameters" | "responses", shared: Record<string, unknown>): void {
  const byShape = new Map(Object.entries(shared).map(([name, value]) => [canonical(value), name]));
  const ref = (value: unknown) => {
    const name = (value as { $ref?: string }).$ref ? undefined : byShape.get(canonical(value));
    return name ? { $ref: `#/components/${kind}/${name}` } : value;
  };
  for (const ops of Object.values(spec.paths ?? {})) {
    for (const op of Object.values(ops ?? {}) as { parameters?: unknown[]; responses?: Record<string, unknown> }[]) {
      if (kind === "parameters" && op?.parameters) op.parameters = op.parameters.map(ref);
      if (kind === "responses" && op?.responses) {
        op.responses = Object.fromEntries(Object.entries(op.responses).map(([status, r]) => [status, ref(r)]));
      }
    }
  }
}

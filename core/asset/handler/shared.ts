import { invalidField, notFoundRefusal, problem, type Refusal } from "../../errors";
import type { Context } from "hono";
import type { AppEnv } from "../../types";
import { accessCtx, authorizeProject } from "../../auth/access";
import type { Project } from "../../project/model";
import { blobScope } from "../../blob/model";
import type { BlobContext } from "../../blob/usecase";
import { CONTENT_SHA256_HEADER, parseSha256Header } from "../integrity";
import { readOriginalSize } from "../original-size";
import { decodeFilenameHeader } from "../../../shared/filename-header";
import { contentEncodingHeaderSchema, isSafeFilename } from "../../../shared/api";

/**
 * Block uploads from unauthenticated callers when anonymous uploads are
 * disabled by the operator. Returns a 401 response or null when the caller
 * is allowed to proceed.
 *
 * Read paths and metadata operations are not gated — only mutation routes
 * that create or modify assets should call this.
 */
export function denyAnonymousUpload(c: Context<AppEnv>): Response | null {
  if (c.get("user")) return null;
  if (c.get("anonymousUploadEnabled")) return null;
  return problem(c, "authentication_required",
    "Anonymous upload is disabled on this server. Please log in with `reearth-serve auth login` and try again.");
}


/**
 * Resolve the project binding for an upload-like action. Documented by
 * `projectIdHeaderParam` (core/openapi.ts).
 * - Anon caller (`!user`): returns `{ project: null }` — falls back to session scope.
 * - Authenticated caller: requires the `X-Project-Id` header AND workspace
 *   membership. Missing header → 400; unknown/unauthorized project → 404.
 */
export async function resolveUploadProject(
  c: Context<AppEnv>,
): Promise<
  | { ok: true; project: Project | null }
  | Refusal
> {
  const user = c.get("user");
  const header = c.req.header("X-Project-Id")?.trim();
  if (!user) {
    return { ok: true, project: null };
  }
  if (!header) {
    return {
      ok: false,
      code: "project_required",
      detail: "Authenticated uploads require the X-Project-Id header",
    };
  }
  const access = await authorizeProject(accessCtx(c), header, "create_asset");
  if (!access.ok) {
    return notFoundRefusal("project_not_found");
  }
  return { ok: true, project: access.value };
}

/**
 * The ledger and scope an upload into `project` is placed with
 * (ADR-017 §3); for a demo upload (no project), the scope of `sessionId`, the
 * anonymous session that owns the asset. Without a scope the upload is stored
 * at its classic key, reserved in the same ledger.
 */
export function blobContext(
  c: Context<AppEnv>,
  project: Project | null,
  sessionId: string | null | undefined,
  sha256: string | undefined,
): BlobContext {
  return { refs: c.get("blobRefs"), scope: uploadScope(c, project, sessionId, sha256) };
}

/** The scope an upload may be stored by hash in: none without a declared hash, or while blob storage is off. */
export function uploadScope(
  c: Context<AppEnv>,
  project: Project | null,
  sessionId: string | null | undefined,
  sha256: string | undefined,
): string | null {
  if (!sha256 || !c.get("blobStorageEnabled")) return null;
  return blobScope(project, sessionId);
}

/**
 * The headers and body of a direct upload (`POST /api/v1/assets` and
 * `POST /api/v1/assets/{id}`), checked before a byte is read.
 *
 * `Content-Length` must be positive — except with `X-Content-SHA256`, where 0
 * (or no body at all) is an upload of an empty file. The use case checks the
 * empty body against the declaration like any other body: it is stored only
 * when the declaration is the SHA-256 of zero bytes, and answers 422
 * otherwise (400 when it is labelled gzip), whatever the workspace holds
 * (ADR-017 §4).
 */
export function parseDirectUploadHeaders(c: Context<AppEnv>):
  | {
    filename: string; size: number; sha256: string | undefined; body: ReadableStream<Uint8Array>;
    contentEncoding?: "gzip"; originalSize?: number;
  }
  | Response {
  const encodedFilename = c.req.header("X-Filename");
  const sha256 = parseSha256Header(c.req.header(CONTENT_SHA256_HEADER));
  const rawBody = c.req.raw.body;
  // A client sending no body at all may omit Content-Length; with a declared
  // hash that is the same request as `Content-Length: 0`.
  const contentLength = c.req.header("Content-Length") ?? (sha256 && sha256 !== "invalid" && !rawBody ? "0" : undefined);
  if (!encodedFilename) return invalidField(c, "X-Filename", "X-Filename is required", "invalid_type");
  if (!contentLength) return invalidField(c, "Content-Length", "Content-Length is required", "invalid_type");
  const filename = decodeFilenameHeader(encodedFilename);
  if (filename === null || !isSafeFilename(filename)) {
    return invalidField(c, "X-Filename", "Invalid X-Filename", "invalid_format");
  }

  const size = parseInt(contentLength, 10);
  if (isNaN(size) || size < 0 || (size === 0 && !sha256)) {
    return invalidField(c, "Content-Length", "Invalid Content-Length", "invalid_format");
  }
  if (sha256 === "invalid") {
    return invalidField(c, CONTENT_SHA256_HEADER, "X-Content-SHA256 must be 64 hex characters", "invalid_format");
  }
  const encoding = c.req.header("Content-Encoding")?.toLowerCase();
  if (encoding && !contentEncodingHeaderSchema.safeParse(encoding).success) {
    return problem(c, "unsupported_media_type", "Content-Encoding must be gzip or identity.");
  }
  const declaredSize = c.req.header("X-Original-Size");
  const originalSize = readOriginalSize(declaredSize);
  if (declaredSize && originalSize === undefined) {
    return invalidField(c, "X-Original-Size", `X-Original-Size must contain only digits and be at most ${Number.MAX_SAFE_INTEGER}`, "invalid_format");
  }
  const body = rawBody ?? (size === 0 ? emptyBody() : null);
  if (!body) return invalidField(c, "body", "Missing request body", "invalid_type");
  return { filename, size, sha256, body, contentEncoding: encoding === "gzip" ? encoding : undefined, originalSize };
}

function emptyBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) { controller.close(); } });
}

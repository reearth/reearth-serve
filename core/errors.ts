import type { Context } from "hono";
import { getPath } from "hono/utils/url";
import { ERROR_CODES, MAX_FIELD_ERRORS, type ErrorCode, type SiteHostVerification } from "../shared/api";

const titles: Record<number, string> = {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  408: "Request Timeout", 409: "Conflict", 413: "Content Too Large", 415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented", 503: "Service Unavailable",
};

const mediaType = "application/problem+json";
type Extra = Partial<SiteHostVerification> & { errors?: { field: string; code: string; detail: string }[] };

export type Refusal = { ok: false; code: ErrorCode; detail: string };
export type NotFoundCode = { [K in ErrorCode]: typeof ERROR_CODES[K] extends 404 ? K : never }[ErrorCode];

const notFoundDetails: Record<NotFoundCode, string> = {
  route_not_found: "Route not found.",
  asset_not_found: "Asset not found",
  version_not_found: "Version not found",
  upload_not_found: "Upload session not found",
  project_not_found: "Project not found",
  workspace_not_found: "Workspace not found",
  member_not_found: "Member not found",
  job_not_found: "Job not found",
  host_not_found: "Host not found",
  webhook_not_found: "Webhook not found",
  bucket_not_found: "Bucket not found",
  credential_not_found: "Credential not found",
};

export function notFoundRefusal(code: NotFoundCode): Refusal {
  return { ok: false, code, detail: notFoundDetails[code] };
}

export function notFoundResponse(c: Context, code: NotFoundCode): Response {
  return problem(c, code, notFoundDetails[code]);
}

export function requestError(c: Context, code: ErrorCode, detail: string, api = isApiRequest(c.req.raw)): Response {
  return api ? problem(c, code, detail) : c.json({ error: detail }, ERROR_CODES[code]);
}

export function problem(c: Context, code: ErrorCode, detail: string, extra?: Extra): Response {
  const res = problemResponse(code, detail, extra);
  return c.newResponse(res.body, res);
}

export function problemResponse(code: ErrorCode, detail: string, extra?: Extra): Response {
  return problemJson(ERROR_CODES[code], code, detail, extra);
}

export function problemJson(status: number, code: string, detail: string, extra?: Extra) {
  const title = titles[status] ?? "Request Failed";
  return Response.json({ title, status, code, detail, ...extra }, { status, headers: { "Content-Type": mediaType } });
}

export function isApiRequest(request: Request) {
  return /^\/api\/v1(?:\/|$)/.test(getPath(request));
}

export function invalidField(c: Context, field: string, detail: string, code = "invalid_value"): Response {
  return problem(c, "invalid_request", detail, { errors: [{ field, code, detail }] });
}

const MAX_UNKNOWN_NAME_LENGTH = 128;

function unknownName(key: string) {
  if (key.length <= MAX_UNKNOWN_NAME_LENGTH) return key;
  let prefix = "";
  let length = 0;
  for (const char of key) {
    prefix += char;
    if (++length === MAX_UNKNOWN_NAME_LENGTH) break;
  }
  return prefix;
}

export function invalidRequest(issues: { path: PropertyKey[]; code: string; message: string; keys?: string[] }[]) {
  const errors = [];
  for (const { path, code, message, keys } of issues) {
    if (code === "unrecognized_keys" && keys) {
      for (const key of keys.slice(0, MAX_FIELD_ERRORS - errors.length)) {
        const field = [...path, unknownName(key)].join(".");
        errors.push({ field, code, detail: "Unknown field." });
      }
    } else {
      errors.push({ field: path.join("."), code, detail: message });
    }
    if (errors.length === MAX_FIELD_ERRORS) break;
  }
  return problemResponse("invalid_request", "Request validation failed.", { errors });
}

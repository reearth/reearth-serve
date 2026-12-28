import type { Context } from "hono";
import { getPath } from "hono/utils/url";
import { ERROR_CODES, MAX_FIELD_ERRORS, type ErrorCode, type SiteHostVerification } from "../shared/api";

const titles: Record<number, string> = {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  408: "Request Timeout", 409: "Conflict", 413: "Content Too Large", 422: "Unprocessable Content",
  429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented", 503: "Service Unavailable",
};

const mediaType = "application/problem+json";
type Extra = Partial<SiteHostVerification> & { errors?: { field: string; code: string; detail: string }[] };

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

export function invalidRequest(issues: { path: PropertyKey[]; code: string; message: string }[]) {
  const errors = issues.slice(0, MAX_FIELD_ERRORS).map(({ path, code, message }) => ({ field: path.join("."), code, detail: message }));
  return problemResponse("invalid_request", "Request validation failed.", { errors });
}

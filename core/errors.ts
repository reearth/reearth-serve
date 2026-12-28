import type { Context, Hono, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { HTTPException } from "hono/http-exception";
import { getPath } from "hono/utils/url";
import { z } from "zod";
import {
  ERROR_CODES, errorResponseSchema, siteHostVerificationSchema, type ErrorCode, type SiteHostVerification,
} from "../shared/api";
import { SIGNED_URLS_PATH } from "./asset/handler/signed-urls";
import type { AppEnv } from "./types";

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
  return response(ERROR_CODES[code], code, detail, extra);
}

function response(status: number, code: string, detail: string, extra?: Extra) {
  const title = titles[status] ?? "Request Failed";
  return Response.json({ title, status, code, detail, ...extra }, { status, headers: { "Content-Type": mediaType } });
}

export function isApiRequest(request: Request) {
  return /^\/api\/v1(?:\/|$)/.test(getPath(request));
}

export function missingRoute(app: Hono<AppEnv>, c: Context<AppEnv>) {
  if (!isApiRequest(c.req.raw)) return c.text("404 Not Found", 404);
  const methods = new Set(app.routes.map((route) => route.method));
  methods.delete("ALL");
  const allow = [...methods].filter((method) =>
    app.router.match(method, c.req.path)[0].some(([[, route]]) => route.method === method));
  if (!allow.length) return problem(c, "route_not_found", "Route not found.");
  if (allow.includes("GET")) allow.push("HEAD");
  if (matchedRoutes(c).some((route) => route.path === SIGNED_URLS_PATH)) allow.push("OPTIONS");
  c.header("Allow", allow.sort().join(", "));
  return problem(c, "method_not_allowed", "This route does not accept that method.");
}

const legacy = errorResponseSchema.extend(siteHostVerificationSchema.partial().shape);
const validation = z.object({
  success: z.literal(false),
  error: z.array(z.object({
    path: z.array(z.union([z.string(), z.number()])), code: z.string(), message: z.string(),
  })),
});

// Reserve the published codes for their specific reasons.
export function generalProblem(status: number, detail: string, extra?: Extra) {
  const name = titles[status]?.toLowerCase().replaceAll(" ", "_");
  const code = name && !Object.hasOwn(ERROR_CODES, name) ? name : `http_${status}`;
  return response(status, code, detail, extra);
}

export function invalidRequest(issues: { path: PropertyKey[]; code: string; message: string }[]) {
  const errors = issues.map(({ path, code, message }) => ({ field: path.join("."), code, detail: message }));
  return problemResponse("invalid_request", "Request validation failed.", { errors });
}

async function convert(c: Context<AppEnv>) {
  const { status, headers } = c.res;
  if (c.error instanceof HTTPException && status === 400 && c.error.message === "Malformed JSON in request body") {
    return problemResponse("invalid_json", "Malformed JSON in request body.");
  }
  if (status === 500) return problemResponse("internal_error", "Internal server error.");
  if (headers.get("Content-Type")?.split(";")[0] === "application/json") {
    let body: unknown;
    try {
      body = await c.res.json();
    } catch {
      return generalProblem(status, "The request failed.");
    }
    const refusal = legacy.safeParse(body);
    if (refusal.success) {
      const { error, code, ...extra } = refusal.data;
      return code ? problemResponse(code, error, extra) : generalProblem(status, error, extra);
    }
    const parsed = validation.safeParse(body);
    if (status === 400 && parsed.success) return invalidRequest(parsed.data.error);
  }
  return generalProblem(status, "The request failed.");
}

export const problemMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.res.status < 400 || c.res.headers.get("Content-Type")?.split(";")[0] === mediaType) return;
  c.res = await convert(c);
  c.res.headers.delete("Content-Length");
};

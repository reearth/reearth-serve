import type { Context, MiddlewareHandler } from "hono";
import { ERROR_CODES, errorResponseSchema, siteHostVerificationSchema, type SiteHostVerification } from "../shared/api";
import { problemJson, problemResponse } from "./errors";
import type { AppEnv } from "./types";

const legacy = errorResponseSchema.extend(siteHostVerificationSchema.partial().shape);

const generalCodes: Record<number, string> = {
  400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 408: "request_timeout",
  409: "conflict", 413: "content_too_large", 422: "unprocessable_content", 429: "too_many_requests",
  501: "not_implemented", 503: "service_unavailable",
};

export function generalProblem(status: number, detail: string, extra?: Partial<SiteHostVerification>) {
  return problemJson(status, generalCodes[status] ?? `http_${status}`, detail, extra);
}

async function convert(c: Context<AppEnv>) {
  const { status, headers } = c.res;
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
      return code && ERROR_CODES[code] === status
        ? problemResponse(code, error, extra)
        : generalProblem(status, error, extra);
    }
  }
  return generalProblem(status, "The request failed.");
}

export const problemMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.res.status < 400 || c.res.headers.get("Content-Type")?.split(";")[0] === "application/problem+json") return;
  c.res = await convert(c);
  c.res.headers.delete("Content-Length");
};

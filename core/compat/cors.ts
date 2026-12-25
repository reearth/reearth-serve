import type { MiddlewareHandler } from "hono";

/** Lets the configured browser origins read a storage API's answers; `exposed` names the response headers they may see. */
export function browserCors(origins: readonly string[], exposed: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("Origin");
    await next();
    if (!origin || !origins.includes(origin)) return;
    const headers = c.res.headers;
    headers.set("Access-Control-Allow-Origin", origin);
    headers.append("Vary", "Origin");
    if (c.req.method === "OPTIONS") {
      headers.set("Access-Control-Allow-Methods", "GET, HEAD, PUT, POST, DELETE");
      const requested = c.req.header("Access-Control-Request-Headers");
      if (requested) headers.set("Access-Control-Allow-Headers", requested);
      headers.set("Access-Control-Max-Age", "3600");
    } else {
      headers.set("Access-Control-Expose-Headers", exposed.join(", "));
    }
  };
}

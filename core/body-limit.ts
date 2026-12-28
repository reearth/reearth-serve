import type { Context, MiddlewareHandler } from "hono";
import { readCapped } from "./compat/gcs/multipart";
import { isApiRequest, problem } from "./errors";
import type { AppEnv } from "./types";

/**
 * The largest body of an API request that is not a file. A route that takes
 * free-form metadata (`userMeta`) sets no size of its own, but D1 stores at
 * most 2,000,000 bytes in one value. The longest list, 10,000 upload parts
 * with their ETags, is about 700 KB.
 */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * The largest password form. It carries the path and query of the page back in
 * `next`. Node and Cloudflare take at most 16 KiB of those, and encoding a form
 * can triple them as a browser sends them, which makes 48 KiB. A password of 128 characters adds 1.2 KB.
 */
export const MAX_FORM_BYTES = 64 * 1024;

/** Null when the body is larger than `max`. Counts what arrives, since `Content-Length` may be missing or wrong. */
export async function readBody({ headers, body }: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(headers.get("Content-Length")) > max) return null;
  return await readCapped(body, max) as Uint8Array<ArrayBuffer> | null;
}

/** `POST /api/v1/assets` and `POST /api/v1/assets/{id}`, whose body is the file and goes on to storage unread. */
export function takesFile(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/v1\/assets(\/(?!uploads$)[^/]+)?$/.test(path);
}

/** Workers pass on the body of a GET, which no route reads and no `Request` can be made with. */
const bodyOf = ({ req }: Context<AppEnv>) => (req.method === "GET" || req.method === "HEAD" ? null : req.raw.body);

/** Answers 413 before a route parses the body. */
export const limitedBody: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (takesFile(c.req.method, c.req.path) || !bodyOf(c)) return next();
  let read: Uint8Array<ArrayBuffer> | null;
  try {
    read = await readBody(c.req.raw, MAX_BODY_BYTES);
  } catch {
    const error = "The request body ended early";
    return isApiRequest(c.req.raw) ? problem(c, "body_incomplete", error) : c.json({ error }, 400);
  }
  if (!read) {
    const error = `The request body is larger than ${MAX_BODY_BYTES} bytes`;
    return isApiRequest(c.req.raw) ? problem(c, "body_too_large", error) : c.json({ error }, 413);
  }
  c.req.raw = new Request(c.req.raw, { body: read });
  await next();
};

/** For routes that all need a user: nobody else's body is read. */
export const bodyNeedsUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (bodyOf(c) && !c.get("user")) return c.json({ error: "Authentication required" }, 401);
  await next();
};

import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { ACCESS_MODES, FILES, RequestTimes, currentTimes, within, type Surface } from "./times";

/** Where Cloudflare can place a D1 database. */
const REGIONS: ReadonlySet<string> = new Set(["WNAM", "ENAM", "WEUR", "EEUR", "APAC", "OC"]);
const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export function parseRequestLog(raw: unknown): boolean {
  if (raw === undefined) return false;
  if (raw === "true") return true;
  throw new Error('REQUEST_LOG must be "true", or unset to log no request');
}

/** Notes the route that answers. Goes ahead of every other handler of an app. */
export function noteRoute(surface: Surface): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const times = currentTimes();
    if (!times) return;
    // The last handler that ran, so a request that a middleware refused has the pattern of that middleware.
    times.answeredBy({ surface, pattern: routePath(c) });
  };
}

/**
 * Answers a request, and writes one line about it once the response has its
 * headers. The line has numbers and words from fixed lists only. Nothing that
 * a caller chose may get in: no path, ID, name, header, host or error text.
 */
export async function logged(
  { method, location }: { method: string; location?: unknown },
  answer: () => Response | Promise<Response>,
): Promise<Response> {
  const times = new RequestTimes();
  let status = 500;
  try {
    const response = await within(times, answer);
    status = response.status;
    return response;
  } finally {
    try {
      write(times, { method, status, location });
    } catch {
      // A line that cannot be written must not cost the caller the answer.
    }
  }
}

function write(times: RequestTimes, { method, status, location }: { method: string; status: number; location: unknown }): void {
  const { ms, route, db, store, kv, queue, directory, dbRegion, about } = times.soFar();
  console.log(JSON.stringify({
    event: "request",
    surface: route?.surface ?? "none",
    route: route?.pattern ?? "none",
    method: METHODS.has(method) ? method : "other",
    status: `${Math.floor(status / 100)}xx`,
    ms, db, store, kv, queue,
    ...(about.file && FILES.includes(about.file) && { file: about.file }),
    ...(about.access && ACCESS_MODES.includes(about.access) && { access: about.access }),
    ...(Object.keys(directory).length > 0 && { directory }),
    ...(dbRegion !== undefined && REGIONS.has(dbRegion) && { dbRegion }),
    ...(typeof location === "string" && /^[A-Z]{3}$/.test(location) && { at: location }),
  }));
}

/**
 * Node runtime: the API and file delivery, on a plain Node process (ADR-012 §5).
 *
 * It serves `/api/*` and `/files/*` from the very same `createApp(deps)` the
 * Worker serves, plus one operational endpoint, `POST /internal/cron`. The
 * React Router UI is **not** served here — SSR on Node is out of scope, and
 * anything outside the two API prefixes returns 404 saying so.
 *
 * Start it with `npm run start:node` (tsx). Configuration is environment
 * variables only; see `config.ts` and the README's "Running on Node" section.
 */
import { serve, type HttpBindings, type ServerType } from "@hono/node-server";
import { createApp } from "../../core/app";
import { GATEWAY_PATH } from "../../adapters/object-gateway/gateway";
import { apexHost, isSiteHost } from "../../core/site/middleware";
import { classifyCompatHost } from "../../core/compat/hosts";
import { PUBLIC_SUFFIX_OVERRIDE_NOTICE } from "../../core/site/isolation";
import { openNodeRuntime, type NodeRuntime } from "./deps";
import { runCron } from "./cron";
import { OpenBodies } from "./open-bodies";
import type { NodeConfig } from "./config";
import { withBodyRead } from "./request-body";

/**
 * The password limiter keys on `CF-Connecting-IP`, else `X-Forwarded-For`. On
 * Workers the edge overwrites the first; a Node process reachable directly
 * would take either from the client. So unless `TRUST_PROXY=true` says a proxy
 * in front sets them, both are replaced by the socket's own address.
 */
function pinClientIp(request: Request, env: HttpBindings | undefined): void {
  request.headers.delete("CF-Connecting-IP");
  const address = env?.incoming.socket.remoteAddress;
  if (address) request.headers.set("X-Forwarded-For", address);
  else request.headers.delete("X-Forwarded-For");
}

export function createNodeHandler(
  runtime: NodeRuntime,
): (request: Request, env?: HttpBindings) => Promise<Response> {
  const { storage, archives } = runtime.deps;
  const baseHost = apexHost(runtime.config.baseUrl);
  const callbackHost = apexHost(runtime.config.containerCallbackUrl);
  const app = createApp({ ...runtime.deps, storage: OpenBodies.recordedBy(storage), archives: { ...archives, storage } });

  const answer = async (request: Request, env: HttpBindings | undefined): Promise<Response> => {
    const bodies = new OpenBodies();
    const response = await bodies.during(() => app.fetch(request));
    const outgoing = env?.outgoing;
    // `close` is not emitted again for a client that has already left.
    if (outgoing?.destroyed) bodies.release();
    // The server cancels the response on `close` as well. It goes first, or it would log each release as an error.
    else outgoing?.once("close", () => setImmediate(() => bodies.release()));
    return response;
  };

  return async (request: Request, env?: HttpBindings): Promise<Response> => {
    if (!runtime.config.trustProxy) pinClientIp(request, env);
    const url = new URL(request.url);

    if (callbackHost && request.headers.get("Host")?.toLowerCase() === callbackHost) {
      // As received, because a URL has its dot segments resolved.
      const target = env?.incoming.url ?? `${url.pathname}${url.search}`;
      if (runtime.objectGateway && target.startsWith(`${GATEWAY_PATH}/`)) return runtime.objectGateway.handle(request, target);
      if (callbackHost !== baseHost) {
        const internal = url.pathname === "/internal/cron" || url.pathname.startsWith("/api/internal/");
        if (!internal) return json({ error: "Not found" }, 404);
        // To the app, any host but its own is a site.
        if (baseHost) request.headers.set("Host", baseHost);
      }
    }

    // Site hosts (ADR-013 B1) serve files at every path, so they are decided
    // before the API-only guard below — and before /internal/cron, which must
    // not be reachable from a hosted origin.
    //
    // The test is "not the apex", not "ends with SITE_HOST_SUFFIX" (B5): a
    // custom domain is unrecognisable from its name, so every non-apex host
    // goes to the app and the app's middleware does the `site_hosts` lookup. A
    // host with no row gets the middleware's plain-text 404; the health check,
    // the docs and the API stay reachable on the apex alone.
    const host = request.headers.get("Host") ?? url.host;
    if (
      classifyCompatHost(host, { api: runtime.deps.compatApiHost, objects: runtime.deps.compatObjectsHost, s3: runtime.deps.compatS3?.host }) ||
      isSiteHost(host, { baseUrl: runtime.deps.baseUrl, suffix: runtime.deps.siteHostSuffix })
    ) {
      return answer(request, env);
    }

    if (url.pathname === "/internal/cron") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      return cron(request, runtime);
    }

    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/files")) {
      return answer(request, env);
    }

    return json(
      {
        error: "Not found",
        detail: "This runtime serves the API only (/api/*, /files/*); the UI is not served here.",
      },
      404,
    );
  };
}

async function cron(request: Request, runtime: NodeRuntime): Promise<Response> {
  const expected = runtime.deps.internalApiSecret;
  if (!expected) {
    // Same fail-closed rule as /api/internal/*: no secret, no endpoint.
    return json({ error: "Internal API not configured" }, 503);
  }
  const match = (request.headers.get("Authorization") ?? "").match(/^Bearer\s+(.+)$/);
  if (!match || !timingSafeEqual(match[1], expected)) {
    return json({ error: "Unauthorized" }, 401);
  }

  try {
    return json(await runCron(runtime));
  } catch (e) {
    console.error("Cron failed:", e);
    return json({ error: "Cron failed" }, 500);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Constant-time compare, mirroring the one guarding /api/internal/*. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/** A file of a few gigabytes from a container takes longer than Node's limit of five minutes. */
const UPLOAD_TIMEOUT_MS = 60 * 60 * 1000;

/** Opens the server's sockets; `onListen` runs once the first accepts connections. */
export function listen(runtime: NodeRuntime, onListen: () => void): ServerType[] {
  const { port, loopbackOnly } = runtime.config;
  const handler = createNodeHandler(runtime);
  const fetch = async (request: Request, env: unknown) => {
    const bindings = env as HttpBindings;
    const response = await handler(request, bindings).catch((e: unknown) => {
      console.error("Request failed:", e);
      return json({ error: "Internal server error" }, 500);
    });
    return withBodyRead(response, bindings.incoming);
  };
  const serverOptions = runtime.objectGateway ? { requestTimeout: UPLOAD_TIMEOUT_MS } : {};
  if (!loopbackOnly) return [serve({ fetch, port, serverOptions }, onListen)];

  // Both, because `localhost` resolves to either and a client may try only one.
  const ipv4 = serve({ fetch, port, hostname: "127.0.0.1", serverOptions }, onListen);
  const ipv6 = serve({ fetch, port, hostname: "::1", serverOptions });
  ipv6.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EADDRNOTAVAIL" && e.code !== "EAFNOSUPPORT") throw e;
    console.warn("No IPv6 loopback on this machine; listening on 127.0.0.1 only");
  });
  return [ipv4, ipv6];
}

export function describeFileStorage({ objectStore, sqlitePath, remoteDatabase }: NodeConfig): string {
  const databaseIsKept = remoteDatabase !== null || sqlitePath !== ":memory:";
  if (!objectStore) {
    return `in memory, lost on restart (set OBJECT_STORE_*${remoteDatabase ? "" : " and SQLITE_PATH"} to keep them)`;
  }
  const bucket = `bucket ${objectStore.bucket} at ${objectStore.endpoint}`;
  return databaseIsKept ? bucket : `${bucket}, not served after a restart (set SQLITE_PATH to keep them)`;
}

export async function main(): Promise<void> {
  const runtime = await openNodeRuntime();
  const { config } = runtime;
  if (config.siteDomainIsPublicSuffix) console.warn(PUBLIC_SUFFIX_OVERRIDE_NOTICE);
  listen(runtime, () => {
    console.log(`reearth-serve (node runtime) listening on http://localhost:${config.port}`);
    console.log(`  base URL:  ${config.baseUrl}`);
    console.log(`  database:  ${config.remoteDatabase?.origin ?? `sqlite ${config.sqlitePath}`}`);
    console.log(`  files:     ${describeFileStorage(config)}`);
    console.log(`  API only:  /api/*, /files/*  (UI is not served by this runtime)`);
    if (config.loopbackOnly) {
      console.log('  loopback only: anonymous upload is on without ANONYMOUS_UPLOAD_IN_PRODUCTION="true", so other machines cannot connect');
    }
  });
}

// `tsx runtime/node/index.ts` runs the server; importing the module does not.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  await main();
}

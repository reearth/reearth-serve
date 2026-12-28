/**
 * Node runtime: the API and file delivery, on a plain Node process (ADR-012 §5).
 *
 * It serves `/api/*` and `/files/*` from the very same `createApp(deps)` the
 * Worker serves, plus one operational endpoint, `POST /internal/cron`. The
 * React Router UI is **not** served here — SSR on Node is out of scope, and
 * anything outside the two API prefixes returns 404 saying so.
 *
 * Start it with `npm run start:node` (`start.ts`, tsx). Configuration is environment
 * variables only; see `config.ts` and the README's "Running on Node" section.
 */
import { createServer as createHttp2Server, Http2ServerRequest } from "node:http2";
import { BlockList, isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { serve, type Http2Bindings, type HttpBindings, type ServerType } from "@hono/node-server";
import { createApp } from "../../core/app";
import { generalProblem, isApiRequest, problemResponse } from "../../core/errors";
import { ERROR_CODES } from "../../shared/api";
import { takesFile } from "../../core/body-limit";
import { GATEWAY_PATH } from "../../adapters/object-gateway/address";
import { apexHost, isSiteHost } from "../../core/site/middleware";
import { classifyCompatHost } from "../../core/compat/hosts";
import { PUBLIC_SUFFIX_OVERRIDE_NOTICE } from "../../core/site/isolation";
import { openNodeRuntime, type NodeRuntime } from "./deps";
import { runCron } from "./cron";
import { PLAIN_NODE, type Platform } from "./platform";
import { checkSettings } from "./settings";
import { OpenBodies } from "./open-bodies";
import { SmallBodies } from "./small-bodies";
import type { NodeConfig, Side } from "./config";
import { withBodyRead } from "./request-body";

/**
 * Writes the client's address to `X-Forwarded-For`, whose first entry the
 * password limiter reads. It is the socket's own address, unless a setting names
 * the proxies in front. `CF-Connecting-IP` belongs to the edge of Workers, and
 * this runtime removes it from every request. With `TRUST_PROXY=true` a proxy
 * has replaced `X-Forwarded-For` already, and this is not called.
 *
 * Most proxies append to `X-Forwarded-For` what they saw and keep what the client
 * sent. With `TRUSTED_PROXY_HOPS`, the entry that the outermost trusted proxy
 * appended is the client, counted from the end.
 */
function pinClientIp(request: Request, env: HttpBindings | undefined, hops: number): void {
  const forwarded = request.headers.get("X-Forwarded-For")?.split(",").map((entry) => entry.trim()) ?? [];
  const address = (hops > 0 && forwarded.at(-hops)) || env?.incoming.socket.remoteAddress;
  if (address) request.headers.set("X-Forwarded-For", address);
  else request.headers.delete("X-Forwarded-For");
}

/** The app decodes a path like this before it looks for a route, so a decision about a route has to as well. */
function decoded(pathname: string): string {
  return pathname.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

const isInternalPath = (path: string) => path.startsWith("/internal/") || path.startsWith("/api/internal/");

export function createNodeHandler(
  runtime: NodeRuntime,
  side: Side = runtime.config.side,
): (request: Request, env?: HttpBindings) => Promise<Response> {
  const { storage, archives } = runtime.deps;
  const baseHost = apexHost(runtime.config.baseUrl);
  const smallBodies = new SmallBodies();
  let toldAboutCloudflare = false;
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
    const throughProxy = side !== "internal";
    const trustProxy = throughProxy && runtime.config.trustProxy;
    if (trustProxy && !toldAboutCloudflare && request.headers.has("CF-Connecting-IP")) {
      toldAboutCloudflare = true;
      console.warn("CF-Connecting-IP is ignored. Behind Cloudflare, set TRUSTED_PROXY_HOPS=1 instead of TRUST_PROXY=true, plus one for each further proxy that appends to X-Forwarded-For");
    }
    request.headers.delete("CF-Connecting-IP");
    if (!trustProxy) pinClientIp(request, env, throughProxy ? runtime.config.trustedProxyHops : 0);
    const url = new URL(request.url);
    const path = decoded(url.pathname);

    if (side === "internal") {
      // As received, because a URL has its dot segments resolved.
      const target = env?.incoming.url ?? `${url.pathname}${url.search}`;
      if (runtime.objectGateway && target.startsWith(`${GATEWAY_PATH}/`)) return runtime.objectGateway.handle(request, target);
      if (!isInternalPath(path)) return json({ error: "Not found" }, 404);
      if (baseHost) request.headers.set("Host", baseHost);
    }

    // Load balancers and Docker probe by address, which the app would take for a site.
    if (baseHost && url.pathname === "/api/v1/health" && isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
      request.headers.set("Host", baseHost);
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
    const compat = classifyCompatHost(host, { api: runtime.deps.compatApiHost, objects: runtime.deps.compatObjectsHost, s3: runtime.deps.compatS3?.host });
    const site = isSiteHost(host, { baseUrl: runtime.deps.baseUrl, suffix: runtime.deps.siteHostSuffix });
    if (side === "public" && !compat && !site && isInternalPath(path)) return json({ error: "Not found" }, 404);

    // Files stream through. The compatibility layer limits the bodies it holds, but for this one.
    const streams = compat ? path !== "/token" : !site && takesFile(request.method, path);
    if (!streams) {
      const small = await smallBodies.read(request);
      if ("refusal" in small) {
        return !compat && !site && isApiRequest(request)
          ? problemResponse(small.code, small.refusal)
          : json({ error: small.refusal }, ERROR_CODES[small.code]);
      }
      request = small.request;
    }

    if (compat || site) return answer(request, env);

    if (url.pathname === "/internal/cron") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      return cron(request, runtime);
    }

    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/files") || isApiRequest(request)) {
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

/** A new machine for the database takes a minute or two to answer. */
const DATABASE_WAIT_MS = 200 * 1000;

const HTTP1 = {
  /** A file of a few gigabytes takes longer than Node's limit of five minutes. */
  requestTimeout: 60 * 60 * 1000,
  /**
   * Longer than a proxy keeps an idle connection. The other way round, a proxy
   * sends a request on a connection that closes at that moment, and answers 502.
   * The load balancer of the AWS module keeps one for 300 seconds.
   */
  keepAliveTimeout: 310 * 1000,
};

/**
 * What a socket does around a handler, whatever is asked: it answers when the
 * handler fails, and leaves the connection fit for the next request. Callers
 * from `refused` get no further.
 */
function answersOf(handler: ReturnType<typeof createNodeHandler>, runtime?: NodeRuntime, refused?: BlockList | null) {
  return async (request: Request, env: unknown) => {
    const bindings = env as HttpBindings | Http2Bindings;
    const { incoming } = bindings;
    const overHttp2 = incoming instanceof Http2ServerRequest;
    // HTTP/2 carries the host outside the headers.
    if (overHttp2) request.headers.set("Host", incoming.authority);
    const api = () => {
      if (!runtime || !isApiRequest(request)) return false;
      const host = request.headers.get("Host") ?? new URL(request.url).host;
      const { compatApiHost, compatObjectsHost, compatS3, baseUrl, siteHostSuffix } = runtime.deps;
      return !classifyCompatHost(host, { api: compatApiHost, objects: compatObjectsHost, s3: compatS3?.host }) &&
        !isSiteHost(host, { baseUrl, suffix: siteHostSuffix });
    };
    if (refused && isListed(incoming.socket.remoteAddress, refused)) {
      return api() ? generalProblem(403, "Forbidden") : json({ error: "Forbidden" }, 403);
    }
    const response = await handler(request, bindings as HttpBindings).catch((e: unknown) => {
      console.error("Request failed:", e);
      return api() ? problemResponse("internal_error", "Internal server error.") : json({ error: "Internal server error" }, 500);
    });
    // An unread body holds up nothing else there, unlike on an HTTP/1.1 connection.
    if (!overHttp2) return withBodyRead(response, incoming, api);
    // A header that HTTP/2 forbids.
    response.headers.delete("Connection");
    return response;
  };
}

/**
 * Opens the server's sockets; `onListen` runs once the first accepts connections.
 * `jobs` holds the addresses of containers, which have no business at the public port.
 */
export function listen(runtime: NodeRuntime, onListen: () => void, jobs: BlockList | null = null): ServerType[] {
  const { port, internalPort, loopbackOnly, http2 } = runtime.config;
  const fetch = answersOf(createNodeHandler(runtime), runtime, jobs);
  const internal = internalPort === null ? [] : [serve({
    fetch: answersOf(createNodeHandler(runtime, "internal")),
    port: internalPort,
    hostname: loopbackOnly ? "127.0.0.1" : undefined,
    serverOptions: HTTP1,
  })];
  if (http2) return [...internal, serve({ fetch, port, createServer: createHttp2Server }, onListen)];
  if (!loopbackOnly) return [...internal, serve({ fetch, port, serverOptions: HTTP1 }, onListen)];

  // Both, because `localhost` resolves to either and a client may try only one.
  const ipv4 = serve({ fetch, port, hostname: "127.0.0.1", serverOptions: HTTP1 }, onListen);
  const ipv6 = serve({ fetch, port, hostname: "::1", serverOptions: HTTP1 });
  ipv6.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EADDRNOTAVAIL" && e.code !== "EAFNOSUPPORT") throw e;
    console.warn("No IPv6 loopback on this machine; listening on 127.0.0.1 only");
  });
  return [...internal, ipv4, ipv6];
}

/** Any network with IPv6 has these, whatever its subnet. */
const LINK_LOCAL = new BlockList();
LINK_LOCAL.addSubnet("fe80::", 10, "ipv6");

/** A socket for both families writes an IPv4 address as `::ffff:10.0.0.1`. */
function isListed(address: string | undefined, list: BlockList): boolean {
  const plain = address?.replace(/^::ffff:(?=\d+\.)|%.*$/g, "") ?? "";
  const family = isIP(plain);
  return (family === 4 && list.check(plain)) || (family === 6 && (list.check(plain, "ipv6") || LINK_LOCAL.check(plain, "ipv6")));
}

export function describeFileStorage({ objectStore, sqlitePath, remoteDatabase }: NodeConfig): string {
  const databaseIsKept = remoteDatabase !== null || sqlitePath !== ":memory:";
  if (!objectStore) {
    return `in memory, lost on restart (set OBJECT_STORE_*${remoteDatabase ? "" : " and SQLITE_PATH"} to keep them)`;
  }
  const bucket = `bucket ${objectStore.bucket} at ${objectStore.endpoint}`;
  return databaseIsKept ? bucket : `${bucket}, not served after a restart (set SQLITE_PATH to keep them)`;
}

export async function main(platform: Platform = PLAIN_NODE): Promise<void> {
  const { errors, warnings } = checkSettings(process.env, platform);
  if (errors.length > 0) throw new Error(["the settings are not valid:", ...errors].join("\n  "));
  for (const warning of warnings) console.warn(`Warning: ${warning}`);

  // As the first process of a container, Node would ignore the signal.
  let servers: ServerType[] = [];
  let stopTimeoutMs = 0;
  process.once("SIGTERM", () => void stop(servers, stopTimeoutMs).then(() => process.exit(0)));

  const runtime = await openNodeRuntime(process.env, platform, DATABASE_WAIT_MS);
  const { config } = runtime;
  if (config.siteDomainIsPublicSuffix) console.warn(PUBLIC_SUFFIX_OVERRIDE_NOTICE);
  const jobs = await runtime.addressesOfJobs();
  stopTimeoutMs = config.stopTimeoutSeconds * 1000;
  servers = listen(runtime, () => {
    console.log(`reearth-serve (node runtime) listening on http://localhost:${config.port}`);
    console.log(`  base URL:  ${config.baseUrl}`);
    console.log(`  database:  ${config.remoteDatabase?.origin ?? `sqlite ${config.sqlitePath}`}`);
    console.log(`  files:     ${describeFileStorage(config)}`);
    console.log(`  API only:  /api/*, /files/*  (UI is not served by this runtime)`);
    if (config.loopbackOnly) {
      console.log('  loopback only: anonymous upload is on without ANONYMOUS_UPLOAD_IN_PRODUCTION="true", so other machines cannot connect');
    }
  }, jobs);
}

/** Lets running requests end, for as long as the platform allows. */
async function stop(servers: ServerType[], timeoutMs: number): Promise<void> {
  const closed = Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.race([closed, sleep(timeoutMs)]);
}

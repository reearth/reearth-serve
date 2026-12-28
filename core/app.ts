import { Hono, type Context, type MiddlewareHandler } from "hono";
import { describeRoute } from "hono-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import { isApiRequest, notFoundResponse, problem, requestError } from "./errors";
import { requestSurface } from "./request-surface";
import { assetRoutes } from "./asset/handler";
import { SIGNED_URLS_PATH, signedUrlCors } from "./asset/handler/signed-urls";
import { deliverUpstream, fileRoutes } from "./file/handler";
import { bodyNeedsUser, limitedBody, MAX_BODY_BYTES, takesFile } from "./body-limit";
import { jobRoutes, jobInternalRoutes } from "./job/handler";
import { refuseUnknown } from "./request";
import { projectGuards, projectRoutes } from "./project/handler";
import { registerInternalEventRoutes } from "./event/handler";
import { actorOf } from "./event/model";
import { workspaceRoutes } from "./workspace/handler";
import { meRoutes } from "./me/handler";
import { authMiddleware, verifyAccessToken } from "./auth/middleware";
import { sessionMiddleware } from "./session/middleware";
import { normalizeSiteHostSuffix, siteHostMiddleware } from "./site/middleware";
import { composeSiteHostResolver } from "./site/resolver";
import { bindsCaller, tenancyErrorResponse, tenancyMiddleware, TENANCY_RETRY_AFTER_SECONDS } from "./tenancy/middleware";
import type { AppEnv, DeliveryHost, Deps } from "./types";
import type { BearerVerifier } from "./access/restricted";
import { grantForCallback } from "./container/grant";
import { buildSpec, jsonError, jsonResponse } from "./openapi";
import { compatHostMiddleware, type CompatHost } from "./compat/hosts";
import { compatApiOrigin } from "./compat/handler";
import { gcsApp } from "./compat/gcs/app";
import { gcsError } from "./compat/gcs/wire";
import { s3App } from "./compat/s3/app";
import { s3Error, s3ErrorResponse } from "./compat/s3/errors";
import { objectReader } from "./compat/layer";
import type { MountedEntry } from "./compat/mounts";
import { objectsHost } from "./compat/objects-host";
import { QuotaExceeded } from "./usage/quota";
import { healthExamples } from "./openapi-examples";
import { healthResponseSchema } from "../shared/openapi";

const eventInternalRoutes = new Hono<AppEnv>();
registerInternalEventRoutes(eventInternalRoutes, (c) => c.get("eventLog"));

/**
 * Builds the HTTP application from an already-assembled dependency set.
 *
 * `createApp` knows nothing about Cloudflare (or any other provider): the
 * env-to-adapter wiring lives in a composition root such as
 * `adapters/cloudflare/cloudflare-deps.ts` (ADR-012 §1).
 */
export function createApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    const api = requestSurface(c.req.raw, deps) === "api";
    const tenancyError = tenancyErrorResponse(err, c, api);
    if (tenancyError) return tenancyError;
    if (err instanceof QuotaExceeded) return requestError(c, "storage_quota_exceeded", err.message, api);
    if (api && err instanceof HTTPException && err.status === 400) {
      if (err.message === "Malformed JSON in request body") return problem(c, "invalid_json", "Malformed JSON in request body.");
      if (err.message === "Invalid Content-Type") return problem(c, "unsupported_media_type", "Send JSON with Content-Type: application/json.");
    }
    if ("getResponse" in err) {
      const res = err.getResponse();
      if (!api || res.status < 400) return c.newResponse(res.body, res);
      for (const [name, value] of res.headers) c.header(name, value);
    }
    console.error(err);
    return api ? problem(c, "internal_error", "Internal server error.") : c.text("Internal Server Error", 500);
  });

  const site = siteApp(deps);
  const objects = objectsApp(deps);
  app.use("*", compatHostMiddleware(
    { api: deps.compatApiHost, objects: deps.compatObjectsHost, s3: deps.compatS3?.host },
    compatDispatch(deps, (req, mountedEntry) => objects.fetch(req, { mountedEntry })),
  ));

  // Site hosts (ADR-013 B1). First of the remaining middlewares and ahead of every
  // route: a request whose Host is `{id}{SITE_HOST_SUFFIX}` must resolve
  // through file delivery and nothing else, so it is dispatched into a
  // file-only app instead of continuing down this router. It also runs before
  // OIDC and session tracking: a hosted page is pure file delivery, and
  // nothing there reads an identity.
  // The resolver decides ID hosts, preview hosts and named hosts in that order
  // (ADR-013 B6). It needs the normalised suffix to rebuild the full hostname
  // a `site_hosts` row is keyed by; when site hosts are off the middleware
  // never calls it.
  const suffix = normalizeSiteHostSuffix(deps.siteHostSuffix);
  app.use("*", siteHostMiddleware({
    suffix: deps.siteHostSuffix,
    // The apex is the one host that is never a site (ADR-013 B5): a custom
    // domain is unrecognisable from its name, so the rule had to become "every
    // host but this one is a candidate".
    baseUrl: deps.baseUrl,
    serve: (req) => site.fetch(req),
    resolve: suffix
      ? composeSiteHostResolver({
        hosts: deps.siteHosts, versions: deps.versions, cache: deps.cache, suffix,
      })
      : undefined,
  }));

  app.notFound((c) => missingRoute(app, c));

  // Ahead of sign-in and sessions, so a probe asks nothing of any store.
  app.get("/api/v1/health",
    describeRoute({
      tags: ["System"],
      summary: "Health check",
      security: [],
      description: "Liveness probe. `anonymousUploadEnabled` tells clients whether uploads without credentials (demo mode) are accepted.",
      responses: {
        200: jsonResponse("Service is up", healthResponseSchema, healthExamples),
      },
    }),
    (c) => c.json({ ok: true, anonymousUploadEnabled: deps.anonymousUploadEnabled }),
  );

  // The mint route's CORS wraps auth and tenancy, so a browser reads their
  // refusals too (ADR-014 §4 Mint).
  app.use(SIGNED_URLS_PATH, signedUrlCors);

  // Authentication middleware (JWKS cache comes from deps).
  //
  // `/api/internal/*` is excluded: it authenticates with the shared secret in
  // the same Authorization header (see `internalApiAuth` below, and the
  // extraction container's callback in container/archive-extractor). Running
  // the OIDC middleware there would try to verify that secret as a JWT and
  // reject every container callback with 401 as soon as an issuer is
  // configured — i.e. in production.
  //
  // `/files/*` is excluded for a second reason (ADR-013 B7): since password
  // protection, `Authorization: Basic` is a meaningful credential there, and
  // the OIDC middleware rejects every Authorization header that is not a
  // Bearer token with 401 — so a `curl -u` against a protected asset would
  // never reach the file handler that knows what to do with it. The same
  // requests already bypass this middleware on a site host (B1: a hosted page
  // is pure file delivery), and the apex path form should not differ.
  app.use("*", exceptAuthless(authMiddleware(deps.auth)));

  app.use("*", tenancyMiddleware(deps.tenancy));

  // Anonymous session tracking (for unauthenticated users). Internal callers
  // are machines with their own credential and own no demo session.
  app.use("*", exceptInternalApi(exceptFileDelivery(sessionMiddleware(deps.sessions, deps.sessionTtlSeconds))));

  // Inject dependencies into all routes
  const bearerVerifier: BearerVerifier | null = deps.auth.issuer
    ? (jwt) => verifyAccessToken(jwt, deps.auth)
    : null;
  app.use("*", injectDeps(deps, { deliveryHost: "apex", bearerVerifier }));

  // Ahead of the routes, whose validators read the body before their handler checks the caller.
  app.use("/api/v1/projects/*", bodyNeedsUser);
  app.use("/api/v1/workspaces/*", bodyNeedsUser);
  app.use("/api/v1/*", limitedBody);
  app.route("/api/v1/projects", projectGuards);
  app.use("/api/v1/*", refuseUnknown);

  // Public API (versioned)
  app.route("/api/v1/assets", assetRoutes);
  app.route("/api/v1/jobs", jobRoutes);
  app.route("/api/v1/me", meRoutes);
  app.route("/api/v1/projects", projectRoutes);
  app.route("/api/v1/workspaces", workspaceRoutes);

  // Before the shared secret's check: an erasure takes a secret of its own.
  app.route("/api/internal/events", eventInternalRoutes);

  // Internal API (no versioning, no compatibility guarantee).
  // Requires the shared secret, or the grant that a container run gets for its
  // own job. These routes mutate job/asset state from the
  // extraction container, so they must never be reachable from public callers.
  // Asset IDs are embedded in public file URLs, so without auth an attacker
  // who sees a permalink could mark the victim's job failed or "complete"
  // with bogus metadata.
  app.use("/api/internal/*", internalApiAuth(deps.internalApiSecret, deps.jobs));
  app.use("/api/internal/*", limitedBody);
  app.route("/api/internal/jobs", jobInternalRoutes);

  // Internal asset existence check (for container TTL checks). An extractor
  // stops at the first 404, which is also how it learns that its upload was
  // rejected by hash verification (ADR-017 §2): the asset is deleted. It does
  // not learn that its version is gone; its reports queue what it wrote.
  app.get("/api/internal/assets/:id/exists", async (c) => {
    const asset = await deps.metadata.find(c.req.param("id"));
    return asset ? c.json({ exists: true }) : c.json({ exists: false }, 404);
  });

  // File delivery (not behind /api — permalink URLs)
  app.route("/files", fileRoutes);

  // OpenAPI spec + Scalar UI
  app.get("/api/v1/doc", async (c) => c.json(await openApiSpec(app)));

  app.get("/api/v1/docs", Scalar({ url: "/api/v1/doc" }));

  return app;
}

function missingRoute(app: Hono<AppEnv>, c: Context<AppEnv>) {
  if (!isApiRequest(c.req.raw)) return c.text("404 Not Found", 404);
  const methods = new Set(app.routes.map((route) => route.method));
  methods.delete("ALL");
  const allow = [...methods].filter((method) =>
    app.router.match(method, c.req.path)[0].some(([[, route]]) => route.method === method));
  if (!allow.length) return notFoundResponse(c, "route_not_found");
  if (allow.includes("GET")) allow.push("HEAD");
  if (matchedRoutes(c).some((route) => route.path === SIGNED_URLS_PATH)) allow.push("OPTIONS");
  c.header("Allow", allow.sort().join(", "));
  return problem(c, "method_not_allowed", "This route does not accept that method.");
}

let cachedSpec: ReturnType<typeof buildSpec> | undefined;

/**
 * The OpenAPI document, built once per isolate. `createApp` runs per request
 * on Workers; routes are identical across apps, so one document serves them
 * all. The cache lives in this module on purpose: it imports every route, so
 * Vite's HMR reloads it (emptying the cache) whenever a route changes.
 */
function openApiSpec(app: Hono<AppEnv>): ReturnType<typeof buildSpec> {
  cachedSpec ??= buildSpec(app)
    .then(declareMiddlewareErrors)
    .catch((e: unknown) => {
      cachedSpec = undefined;
      throw e;
    });
  return cachedSpec;
}

type Spec = Awaited<ReturnType<typeof buildSpec>>;

function declareMiddlewareErrors(spec: Spec): Spec {
  const response = (description: string) => ({
    description,
    content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
  });
  const ref = (name: string) => ({ $ref: "#/components/responses/" + name });
  const invalid = "Invalid field, header or parameter (`invalid_request`).";
  const incomplete = "The request body ended early (`body_incomplete`).";
  const malformed = "Malformed JSON (`invalid_json`).";
  const credentials = "Invalid bearer token (`invalid_token`), unknown account (`unknown_account`), or malformed session ID without a bearer token (`invalid_session`).";
  const blocked = "The server blocks requests from this address (`address_blocked`).";
  const busy = "On Node, a write can also return `server_busy` when too many bodies arrive at once.";
  const retryAfter = { type: "integer", const: TENANCY_RETRY_AFTER_SECONDS } as const;
  spec.components ??= {};
  spec.components.responses = {
    ...spec.components.responses,
    AddressBlocked: response(blocked),
    Forbidden: response("Permission denied (`permission_denied`). " + blocked),
    BadRequest: response(invalid),
    BadWriteRequest: response(invalid + " " + incomplete),
    BadJsonRequest: response(invalid + " " + malformed + " " + incomplete),
    Unauthorized: response("Sign-in required (`authentication_required`). " + credentials),
    InvalidCredentials: response(credentials),
    UploadUnauthorized: response("Anonymous uploads disabled (`authentication_required`). " + credentials),
    BodyTimeout: response("The request body took too long to arrive (`body_timeout` on Node)."),
    BodyTooLarge: response(`The request body is larger than ${MAX_BODY_BYTES} bytes`),
    InternalError: response("Internal server error (`internal_error`)."),
    WebhookChangeUnavailable: response("Authorization is unavailable or the webhook host lookup failed. " + busy),
    TenancyUnavailable: {
      ...response("Authorization service unavailable (`authorization_unavailable`). " + busy),
      headers: {
        "Retry-After": {
          description: "Seconds to wait before retrying when authorization is unavailable",
          schema: retryAfter,
        },
      },
    },
  };
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(item ?? {})) {
      if (!op || typeof op !== "object" || !("responses" in op) || !op.responses) continue;
      const replies = op.responses;
      if (!path.startsWith("/api/v1/")) {
        replies[500] ??= {
          description: "Internal server error",
          content: {
            "text/plain": { schema: { type: "string" } },
            "application/json": { schema: { $ref: "#/components/schemas/Error" } },
          },
        };
        continue;
      }
      replies[403] ??= ref("AddressBlocked");
      replies[500] ??= ref("InternalError");
      if (!bindsCaller(path)) continue;
      if (/^\/api\/v1\/(me|projects|workspaces)(\/|$)/.test(path)) {
        op.security = [{ bearerAuth: [] }];
        replies[401] = ref("Unauthorized");
      } else {
        replies[401] ??= ref("InvalidCredentials");
        if ("description" in replies[401]) replies[401] = { ...replies[401], description: replies[401].description + ". " + credentials };
      }
      replies[503] ??= ref("TenancyUnavailable");

      const buffered = method !== "get" && !takesFile(method.toUpperCase(), path);
      const json = op.requestBody && "content" in op.requestBody && "application/json" in op.requestBody.content;
      if (buffered) {
        replies[408] ??= ref("BodyTimeout");
        replies[413] ??= ref("BodyTooLarge");
        if ("description" in replies[503]) replies[503] = { ...replies[503], description: replies[503].description + ". " + busy };
      }
      if (json) replies[415] ??= ref("UnsupportedMediaType");

      const bad = replies[400];
      if (!bad || "$ref" in bad) {
        replies[400] = ref(json ? "BadJsonRequest" : buffered ? "BadWriteRequest" : "BadRequest");
      } else {
        const reasons = [bad.description.replace(/\.?$/, ".")];
        if (!bad.description.includes("invalid_request")) reasons.push(invalid);
        else reasons.push("Invalid parameters also return `invalid_request`.");
        if (json && !bad.description.includes("invalid_json")) reasons.push(malformed);
        if (buffered) reasons.push(incomplete);
        replies[400] = { ...bad, description: reasons.join(" ") };
      }
    }
  }
  return spec;
}

/**
 * The router a site host is served by (ADR-013 B1): file delivery and nothing
 * else. It is a separate Hono instance rather than a path guard on the main
 * app because "no API route can match here" is then a property of the router,
 * not of a rule someone has to remember when adding a route.
 */
export function siteApp(deps: Deps) {
  const app = new Hono<AppEnv>();
  // No auth and no session middleware: a hosted page is capability-URL file
  // delivery, and the handlers below read neither `user` nor `sessionId`. No
  // bearer verifier either: a restricted asset on a site host accepts only a
  // delivery token (ADR-014 §5).
  app.use("*", injectDeps(deps, { deliveryHost: "site", bearerVerifier: null }));
  app.route("/files", fileRoutes);
  return app;
}

function objectsApp(deps: Deps) {
  const app = new Hono<AppEnv>();
  app.use("*", injectDeps(deps, { deliveryHost: "objects", bearerVerifier: null }));
  app.route("/files", fileRoutes);
  return app;
}

function compatDispatch(
  deps: Deps,
  objectsFetch: (req: Request, entry: MountedEntry | null) => Response | Promise<Response>,
): (host: CompatHost, req: Request) => Response | Promise<Response> {
  const apiOrigin = compatApiOrigin(deps.compatApiHost, deps.baseUrl);
  const gcs = apiOrigin ? gcsApp(deps, apiOrigin) : null;
  const s3 = deps.compatS3 ? s3App(deps, deps.compatS3, deps.baseUrl) : null;
  const objects = objectsHost(objectReader(deps), objectsFetch, deliverUpstream);
  return (host, req) => {
    switch (host.kind) {
      case "gcs-api":
        return gcs ? gcs.fetch(req) : gcsError("xml", "not_implemented");
      case "gcs-api-virtual-host":
        return gcsError("xml", "not_implemented", `Not implemented: virtual-hosted-style URLs. Use path-style URLs on ${deps.compatApiHost}.`);
      case "s3-api":
        return s3 ? s3.fetch(req) : s3ErrorResponse(s3Error("NotImplemented"));
      case "s3-virtual-host":
        return s3ErrorResponse(s3Error("NotImplemented", `Virtual-hosted-style addressing is not implemented. Use path-style URLs on ${deps.compatS3?.host}.`));
      case "objects-path-style":
      case "objects-virtual-host":
      case "objects-no-bucket":
        return objects(host, req);
    }
  };
}

/** Request-independent collaborators, read off the context by every handler. */
function injectDeps(
  deps: Deps,
  opts: { deliveryHost: DeliveryHost; bearerVerifier: BearerVerifier | null },
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get("user");
    const recording = user ? deps.recordAs(actorOf(user)) : deps;
    c.set("metadata", recording.metadata);
    c.set("versions", recording.versions);
    c.set("storage", deps.storage);
    c.set("uploadSessions", deps.uploadSessions);
    c.set("presignedUrls", deps.presignedUrls);
    c.set("jobs", deps.jobs);
    c.set("ttlSeconds", deps.ttlSeconds);
    c.set("baseUrl", deps.baseUrl);
    c.set("projects", deps.projects);
    c.set("extractionQueue", deps.extractionQueue);
    c.set("thumbnailQueue", deps.thumbnailQueue);
    c.set("verificationQueue", deps.verificationQueue);
    c.set("backfillQueue", deps.backfillQueue);
    c.set("integrityBackfills", deps.integrityBackfills);
    c.set("thumbnails", deps.thumbnails);
    c.set("requestLimits", deps.requestLimits);
    c.set("writes", recording.writes);
    c.set("storageUsage", deps.storageUsage);
    c.set("pendingCleanup", deps.pendingCleanup);
    c.set("afterAnswer", deps.afterAnswer);
    c.set("blobRefs", deps.blobRefs);
    c.set("anonymousUploadEnabled", deps.anonymousUploadEnabled);
    c.set("blobStorageEnabled", deps.blobStorageEnabled);
    c.set("siteHostSuffix", deps.siteHostSuffix);
    c.set("siteHosts", recording.siteHosts);
    c.set("dns", deps.dns);
    c.set("customHostnames", deps.customHostnames);
    c.set("siteFallbackOrigin", deps.siteFallbackOrigin);
    c.set("cache", deps.cache);
    c.set("signingSecret", deps.signingSecret);
    c.set("credentialedOrigins", deps.credentialedOrigins);
    c.set("archives", deps.archives);
    c.set("archiveSettings", deps.archiveSettings);
    c.set("deliveryTokens", deps.deliveryTokens);
    c.set("compat", deps.compat);
    c.set("eventLog", deps.eventLog);
    c.set("webhooks", deps.webhooks);
    c.set("compatApiHost", deps.compatApiHost);
    c.set("compatS3", deps.compatS3);
    c.set("compatUpstreams", deps.compatUpstreams);
    c.set("deliveryHost", opts.deliveryHost);
    c.set("bearerVerifier", opts.bearerVerifier);
    await next();
  };
}

/**
 * Constant-time comparison so secret validation doesn't leak length/contents
 * via timing differences. Returns false on any length mismatch.
 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

const INTERNAL_API_PREFIX = "/api/internal/";
const FILES_PREFIX = "/files";

/**
 * Run `mw` for every request except `/api/internal/*`. Internal callers
 * present a shared secret, not an end-user identity, so the OIDC and session
 * middlewares must not see them. The context vars those middlewares would
 * have set are filled with `null` so the rest of the app can still read them.
 */
function exceptInternalApi(mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> {
  return exceptPrefixes([INTERNAL_API_PREFIX], mw);
}

/**
 * The same, plus `/files/*`: neither the internal API nor file delivery
 * carries an end-user identity this middleware could establish.
 */
function exceptAuthless(mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> {
  return exceptPrefixes([INTERNAL_API_PREFIX, FILES_PREFIX], mw);
}

function exceptPrefixes(prefixes: string[], mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> {
  // A prefix must end at a segment boundary: `/files` exempts `/files` and
  // `/files/…` but never a future `/filestore`, which would otherwise inherit
  // an exemption nobody meant to give it.
  const matches = (path: string, prefix: string) =>
    path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
  return async (c, next) => {
    if (!prefixes.some((prefix) => matches(c.req.path, prefix))) return mw(c, next);
    if (c.get("caller") === undefined) c.set("caller", null);
    if (c.get("sessionId") === undefined) c.set("sessionId", null);
    await next();
  };
}

function exceptFileDelivery(mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const path = c.req.path;
    if (path !== "/files" && !path.startsWith("/files/")) return mw(c, next);
    c.set("sessionId", null);
    await next();
  };
}

function internalApiAuth(expected: string | undefined, jobs: Deps["jobs"]): MiddlewareHandler {
  return async (c: Context, next) => {
    if (!expected) {
      // Fail closed: without a configured secret the internal API is unsafe
      // to expose at all, so refuse every request rather than authenticate
      // nothing.
      return c.json({ error: "Internal API not configured" }, 503);
    }
    const header = c.req.header("Authorization") ?? "";
    const m = header.match(/^Bearer\s+(.+)$/);
    if (!m) return c.json({ error: "Unauthorized" }, 401);
    if (!timingSafeEqual(m[1], expected)) {
      const grant = await grantForCallback({ secret: expected, jobs }, m[1], c.req.method, c.req.path);
      if (!grant) return c.json({ error: "Unauthorized" }, 401);
      c.set("runGrant", grant);
    }
    await next();
  };
}

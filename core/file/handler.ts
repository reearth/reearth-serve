import { Hono, type Context } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import type { AppEnv, DeliveryHost } from "../types";
import { startDecompressing } from "../asset/compression";
import { extractionCompleted, type AssetMetadata } from "../asset/model";
import type { FileStorage } from "../asset/repository";
import { isSettled } from "../asset/usecase/resolve-version";
import type { UpstreamHit } from "../compat/fallback";
import type { OpenObject } from "../compat/layer";
import { missingObjectResponse } from "./missing-object";
import { isOriginal, legacyThumbKey, versionThumbKey } from "../asset/usecase/shared";
import { cacheControlFor, etagMatches, ifMatchHolds, ifRangeHolds, representationEtag, type CachePolicy } from "./caching";
import { addVary, applyCors, preflightResponse, type CorsPolicy } from "./cors";
import { contentHeaders } from "./disposition";
import { sentMediaType } from "./media-type";
import { handleAuthSubmit } from "../access/form";
import { accessModeOf, AUTH_PATH_SEGMENT, resolveAccess, type AccessDeps, type AccessResolution } from "../access/resolve";
import { decoyPasswordCheck } from "../access/password";
import type { BearerDecision } from "../access/restricted";
import { deliveryPolicy, type ServiceGrant, type VisitorGrant } from "../access/grant";
import { readDeliveryRequest } from "../access/request";
import { toUnixSeconds, type AssetPath } from "../access/token";
import type { VerifiedCaller } from "../auth/types";
import { accessCtx, authorizeAsset } from "../auth/access";
import { enterCaller, tenancyErrorResponse } from "../tenancy/middleware";
import { UnknownAccountError } from "../tenancy/port";
import { SITE_PREVIEW_HEADER, type SitePreview } from "../site/middleware";
import { hostingFor, isControlFile, readSiteHostingInPlace } from "../site/hosting";
import {
  applySiteHeaders, siteRedirect, siteRedirectResponse, targetFilePath,
} from "./site-routing";
import { errorResponseSchema } from "../../shared";
import { parseRange, resolveRange, sliceStream, withLength, withLengthOnceEnded, type RangeRequest } from "./stream";
import { archiveFallback, fileSource, hasIndex, isRefused, locate, type Located, type Lookup } from "./locate";
import { currentTimes } from "../request-log/times";
import { CONTENT_SHA256_HEADER } from "../asset/integrity";
import {
  isThumbnailSize,
  thumbnailFilename,
  THUMBNAIL_CONTENT_TYPE,
  type ThumbnailSize,
} from "../thumbnail/sizes";

/** Read the site middleware's preview marker; anything else is not one. */
function sitePreview(value: string | undefined): SitePreview | null {
  return value === "pinned" || value === "latest" ? value : null;
}

// Detect a thumbnail request. Returns the requested size on success, "invalid"
// if the request explicitly named an unknown size (→ 400), or null if not a
// thumb request.
function detectThumbRequest(
  filePath: string,
  query: string | undefined,
): ThumbnailSize | "invalid" | null {
  // Query-parameter form: ?thumb=xs takes precedence.
  if (query !== undefined) {
    return isThumbnailSize(query) ? query : "invalid";
  }
  // Path form: _thumbs/<size>.webp
  const match = filePath.match(/^_thumbs\/([^/]+)\.webp$/);
  if (!match) return null;
  return isThumbnailSize(match[1]) ? match[1] : "invalid";
}

/**
 * The archive's own `404.html`, served with status 404 (ADR-013 C1).
 *
 * No `ETag` and no `Cache-Control` but `no-store`: a 404 body is not a
 * representation of the requested URL, so caching or revalidating it would
 * attach the error page's identity to a path that may exist tomorrow.
 *
 * Null when the page cannot be read.
 */
async function serve404Page(located: Located, siteHost: boolean): Promise<Response | null> {
  const isGzipStored = located.contentEncoding === "gzip";
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    ...contentHeaders(located.mediaType, located.displayName, siteHost),
  };
  if (!isGzipStored) headers["Content-Length"] = String(located.file.size);
  const body = isGzipStored ? await startDecompressing(located.file.body) : located.file.body;
  return body && new Response(body, { status: 404, headers });
}

// File delivery is capability by default; `resolveAccess` when the asset's
// mode says so (ADR-013 B7, ADR-014 §5).
//
// For a `public` asset, knowing the ID grants the download, and
// `resolveAccess` costs one string comparison on a row already in hand. A
// `password` or `restricted` asset is checked here, before any storage I/O,
// on every URL form that reaches this router. Any further access check
// belongs in `core/access/`, behind `resolveAccess`, not inline below.
export const fileRoutes = new Hono<AppEnv>();

interface HostRules {
  siteAccess: boolean;
  requestOrigin: boolean;
  siteDisposition: boolean;
  siteFeatures: boolean;
  noindexPreviews: boolean;
  path: "request" | "own-file";
  refusals: "as-resolved" | "missing-object";
}

const HOST_RULES: Record<DeliveryHost, HostRules> = {
  apex: {
    siteAccess: false, requestOrigin: false, siteDisposition: false, siteFeatures: true, noindexPreviews: false,
    path: "request", refusals: "as-resolved",
  },
  site: {
    siteAccess: true, requestOrigin: true, siteDisposition: true, siteFeatures: true, noindexPreviews: true,
    path: "request", refusals: "as-resolved",
  },
  objects: {
    siteAccess: true, requestOrigin: true, siteDisposition: false, siteFeatures: false, noindexPreviews: false,
    path: "own-file", refusals: "missing-object",
  },
};

const hostRules = (c: Context<AppEnv>): HostRules => HOST_RULES[c.get("deliveryHost")];

// Last on the way out, so no `_headers` rule and no branch below can drop it.
fileRoutes.use("*", async (c, next) => {
  await next();
  c.res.headers.set("X-Content-Type-Options", "nosniff");
});

/** What `resolveAccess` and the auth form need, off the request context. */
function accessDeps(c: Context<AppEnv>, asset: AssetMetadata, urlId: string): AccessDeps {
  return {
    metadata: c.get("metadata"),
    limits: c.get("requestLimits"),
    signingSecret: c.get("signingSecret"),
    // Set by the composition root when it builds the file-only site router, not
    // read from a header: a visitor cannot claim to be on a site host.
    siteHost: hostRules(c).siteAccess,
    urlId,
    verifyBearer: c.get("bearerVerifier"),
    tokens: c.get("deliveryTokens"),
    authorize: (caller) => authorizeBearer(c, asset, caller),
  };
}

/**
 * A verified bearer on a restricted asset (ADR-014 §5 step 3.2). The only
 * place `/files` binds a caller, so public and password reads never reach the
 * directory. Every refusal reads like a missing asset except an outage, which the client should retry.
 */
async function authorizeBearer(
  c: Context<AppEnv>,
  asset: AssetMetadata,
  caller: VerifiedCaller,
): Promise<BearerDecision> {
  const refuse = (res: Response): BearerDecision => {
    res.headers.set("Cache-Control", "no-store");
    return { ok: false, response: res };
  };
  try {
    await enterCaller(c, caller);
    const decision = await authorizeAsset(accessCtx(c), asset, "read_asset");
    return decision.ok ? { ok: true } : refuse(c.json({ error: "File not found" }, 404));
  } catch (err) {
    if (err instanceof UnknownAccountError) return refuse(c.json({ error: "File not found" }, 404));
    const outage = tenancyErrorResponse(err as Error, c, false);
    if (outage) return refuse(outage);
    throw err;
  }
}

// POST …/_serve/auth — the password form's endpoint (ADR-013 B7).
//
// Registered ahead of the catch-all and for POST only, which is what stops an
// archive that happens to contain a file named `_serve/auth` from shadowing it:
// that file is still served on GET, and file lookup never sees a POST. On a
// site host the visitor posts to `/_serve/auth` and the site middleware
// rewrites it to exactly this path.
fileRoutes.post(`/:id/${AUTH_PATH_SEGMENT}`, async (c) => {
  const id = c.req.param("id");
  const served = await c.get("versions").findServed(id);
  if (!served) return c.json({ error: "File not found" }, 404);
  currentTimes()?.isAbout({ access: accessModeOf(served.asset) });
  const res = await handleAuthSubmit(served.asset, c.req.raw, accessDeps(c, served.asset, id));
  // Null means the asset is not protected: there is no auth endpoint on a
  // public asset, and saying so would confirm the ID.
  return res ?? c.json({ error: "File not found" }, 404);
});

/**
 * The origins a cookie read may be credentialed for: Serve's own and
 * `CREDENTIALED_ORIGINS`. The own origin comes from `BASE_URL`, never from
 * `c.req.url`, which reads `http://` behind a TLS-terminating proxy. On a site
 * host it is `BASE_URL`'s scheme with the request's host.
 */
function trustedOrigins(c: Context<AppEnv>): string[] {
  let base: URL;
  try {
    base = new URL(c.get("baseUrl"));
  } catch {
    return [...c.get("credentialedOrigins")];
  }
  const own = hostRules(c).requestOrigin
    ? `${base.protocol}//${(c.req.header("Host") ?? new URL(c.req.url).host).toLowerCase()}`
    : base.origin;
  return [own, ...c.get("credentialedOrigins")];
}

function corsPolicy(c: Context<AppEnv>, proof: CorsPolicy["proof"]): CorsPolicy {
  return { proof, origin: c.req.header("Origin") ?? null, trustedOrigins: trustedOrigins(c) };
}

const FILE_PATH = "/:id/:path{[\\s\\S]+}";

// Preflight. It carries no credentials and proves nothing, so it is answered
// without an access check and without reading the asset (ADR-013 B7).
fileRoutes.on("OPTIONS", ["/:id", "/:id/", FILE_PATH], (c) => preflightResponse(corsPolicy(c, null)));

// GET /files/:id                 — single-file asset, or an archive's index.html
// GET /files/:id/:filename       — serve single-file asset
// GET /files/:id/path/to/file    — serve extracted file from archive asset
// GET /files/:id/path/to/dir/    — serve path/to/dir/index.html
// HEAD is answered by Hono re-dispatching as GET and dropping the body.
async function serveRoute(c: Context<AppEnv, typeof FILE_PATH>): Promise<Response> {
  const versions = c.get("versions");
  const storage = c.get("storage");
  const id = c.req.param("id");

  // Strip `serve_token` before anything else reads the query (ADR-014 §4).
  const delivery = readDeliveryRequest(c.req.raw, id);

  // Errors raised before the asset is known carry no proof, so they take the
  // refusal policy, which discloses nothing about the asset's mode.
  const refusalCors = corsPolicy(c, null);
  const refuse = (res: Response): Response => {
    applyCors(res.headers, refusalCors);
    return res;
  };
  if (delivery.path === null) return refuse(c.json({ error: "Invalid path" }, 400));
  const rules = hostRules(c);

  // Resolve asset + version
  const resolved = await versions.findServed(id);
  if (!resolved) {
    if (rules.refusals === "missing-object") return missingObject(c);
    return refuse(c.json({ error: "File not found" }, 404, { "Cache-Control": "no-store" }));
  }

  const { asset, version } = resolved;
  // On the objects host, a key that names no object can resolve to the asset beside it.
  if (c.get("deliveryHost") !== "objects") currentTimes()?.isAbout({ access: accessModeOf(asset) });
  const src = fileSource({ storage, archives: c.get("archives"), archiveSettings: c.get("archiveSettings") }, asset, version);
  const [own] = src.layouts;
  const filename = own.filename as AssetPath;
  const filePath = rules.path === "own-file" ? filename : delivery.path;

  // The access check (ADR-013 B7, ADR-014 §5), before any storage I/O and
  // before the thumbnail branch: a protected asset's thumbnail is as much of a
  // leak as its index page. Every refusal comes back as the resolution's own
  // response; only the CORS headers are added to it, so a browser fetch can
  // read the 401 rather than seeing an opaque network error.
  const check = () => resolveAccess(asset, {
    request: delivery.request,
    carry: delivery.carry,
    versionId: version?.id ?? null,
    matchPath: own.archive ? filePath : filename,
  }, accessDeps(c, asset, id));
  const granted = rules.refusals === "missing-object"
    ? await grantOrMissingObject(c, asset, check)
    : await grantOrRefusal(check, refuse);
  if (granted instanceof Response) return granted;
  const policy = deliveryPolicy(granted, toUnixSeconds(Date.now()));
  const cors = corsPolicy(c, policy.proof);
  // Redirects Serve builds inside the asset keep a query token, so the next
  // request carries the same proof (ADR-014 §4 Response).
  const redirectSearch = granted.proof === "token" ? delivery.sentSearch : delivery.url.search;

  /** Everything that leaves this route goes through here. */
  const decorate = (res: Response): Response => {
    addVary(res.headers, ...policy.vary);
    if (policy.noStoreMisses && res.status >= 300 && res.status !== 304) res.headers.set("Cache-Control", "no-store");
    if (policy.noReferrer) res.headers.set("Referrer-Policy", "no-referrer");
    applyCors(res.headers, cors);
    return res;
  };

  // A URL that names a version ID is pinned: its bytes can never change, so
  // the response may be cached forever. Asset-ID URLs follow the active
  // version and must stay revalidatable (ADR-013 A2).
  //
  // `latest--name` is the exception: the site middleware resolved it to a
  // version ID so the right bytes are served, but the host follows the asset
  // and the version under it moves on the next upload. It says so with the
  // preview header, and the response stays revalidatable (ADR-013 B4).
  const preview = sitePreview(c.req.header(SITE_PREVIEW_HEADER));
  const pinned = version !== null && id === version.id && preview !== "latest";

  if (!own.archive) {
    const thumb = detectThumbRequest(delivery.path, delivery.url.searchParams.get("thumb") ?? undefined);
    if (thumb === "invalid") return decorate(c.json({ error: "Invalid thumbnail size" }, 400));
    if (thumb) {
      return decorate(await serveThumbnail(storage, asset, version, thumb, cacheControlFor({ pinned: pinned && isSettled(version), contentType: THUMBNAIL_CONTENT_TYPE }, policy), conditionsOf(c.req.raw)));
    }
  }

  const servesSite = rules.siteFeatures && src.layouts.some((l) => l.archive);

  // `_headers` / `_redirects` (ADR-013 C3).
  const { container } = version ?? asset;
  const parsedAtUpload = container !== undefined && !("format" in container);
  const hosting = servesSite
    ? src.inPlace
      ? (version ?? asset).hosting ?? (parsedAtUpload ? null : await readSiteHostingInPlace(src, src.inPlace, "entry"))
      : hostingFor(asset, version)
    : null;

  // The control files are the site's configuration, not its content. They are
  // answered as a miss so an archive cannot publish its own rule set — and
  // nothing else changes, including the file list API, which is tooling.
  if (servesSite && isControlFile(filePath)) {
    return decorate(c.json({ error: "File not found" }, 404));
  }

  // A forced rule (`!`) is consulted before the lookup, so it can shadow a file
  // that exists. Ordering matters beyond that: `resolveAccess` already ran, so
  // a protected site's redirect map cannot be probed without the password.
  let servePath: string = filePath;
  let rewritten = false;
  if (hosting) {
    const forced = siteRedirect(hosting, servePath, "force");
    if (forced) {
      if (forced.status === 200) {
        servePath = targetFilePath(forced.to);
        rewritten = true;
      } else {
        return decorate(siteRedirectResponse(forced, {
          assetId: id, search: redirectSearch, protected: policy.private,
        }));
      }
    }
  }

  const conditions = conditionsOf(c.req.raw);
  const entry = rules.path === "own-file" ? c.env.mountedEntry : null;
  let found = entry ? await entry(asset, version, conditions) : await locate(src, servePath, conditions);
  // Whether the path was missing and something else answers for it.
  let fellBack = false;

  // Plain rules apply only to a path that is not a file — Netlify's shadowing
  // semantics — so they are consulted here, after the lookup missed and before
  // the directory probe and C1's fallbacks.
  if (!found && hosting) {
    const fallbackRule = siteRedirect(hosting, servePath, "fallback");
    if (fallbackRule && fallbackRule.status !== 200) {
      return decorate(siteRedirectResponse(fallbackRule, {
        assetId: id, search: redirectSearch, protected: policy.private,
      }));
    }
    // One rewrite, never a chain: a rule whose target is itself rewritten would
    // be a loop with no natural end, and `!rewritten` is the whole guard.
    if (fallbackRule && !rewritten) {
      servePath = targetFilePath(fallbackRule.to);
      rewritten = true;
      fellBack = true;
      found = await locate(src, servePath, conditions);
    }
  }

  if (isRefused(found)) {
    return decorate(c.json({ error: found.error }, found.refused));
  }

  let located = found;
  if (!located && !servesSite) return decorate(c.json({ error: "File not found" }, 404));
  if (!located) {
    // `/files/:id/docs` where `docs/index.html` exists: redirect to the slash
    // form so relative links inside the page resolve against the directory.
    // Path-only, so it never names a scheme a TLS-terminating proxy hid.
    if (servePath !== "" && !servePath.endsWith("/") && (await hasIndex(src, servePath))) {
      return decorate(c.redirect(`${delivery.url.pathname}/${redirectSearch}`, 301));
    }

    // SPA fallback and `404.html` (ADR-013 C1). Both sit here: after the access
    // check, after the A1 lookup and after the directory-redirect probe, so a
    // protected asset is challenged before anything is served and a real
    // directory still redirects rather than rendering the app shell.
    const fallback = await archiveFallback(src, servePath, asset.spa === true, conditions);
    if (!fallback) return decorate(c.json({ error: "File not found" }, 404));
    if (fallback.kind === "notFound") {
      const page = await serve404Page(fallback.located, rules.siteDisposition);
      if (!page) return decorate(c.json({ error: "File not found" }, 404));
      return decorate(applySiteHeaders(page, hosting, servePath, rules.siteDisposition));
    }
    // The SPA case rejoins the normal path below, so the index is served by
    // exactly the code a direct hit on `/index.html` takes: gzip passthrough,
    // ETag, conditional requests, the A2 cache policy and `noindex` on a
    // preview host all come from there rather than being restated here.
    located = fallback.located;
    fellBack = true;
  }

  // Until its extraction is complete, what an archive answers can change: files
  // and the site's rules are still to come, and an entry read in place gets the
  // ETag and content type of its stored copy. The original itself stays as it
  // is. After that, an original that was not readable this time may still hold
  // the path that something else answered for.
  const settled = !own.archive || servePath === own.filename
    || (extractionCompleted(version ?? asset) && !(fellBack && src.missed));
  const immutable = pinned && isSettled(version) && settled;
  const res = await sendLocated(located, {
    ...conditions,
    cacheControl: cacheControlFor({ pinned: immutable, contentType: sentMediaType(located.mediaType) }, policy),
    siteHost: rules.siteDisposition,
    storedEncoding: "omit",
    farRange: "whole",
  });

  // `_headers` rules go on first, so everything the handler sets below — and
  // everything `sendLocated` already set — wins over a rule that named the same
  // header (ADR-013 C3).
  applySiteHeaders(res, hosting, servePath, rules.siteDisposition);

  // A preview host serves the same pages as the production name: same content,
  // several URLs, only one of which should be indexed (ADR-013 B4). That covers
  // the version-ID host (pinned), `v{n}--name` and `latest--name` — the last of
  // which is not pinned and so needs saying separately. Asset-ID hosts and the
  // `/files/…` path form are unaffected.
  if (rules.noindexPreviews && (pinned || preview)) res.headers.set("X-Robots-Tag", "noindex");

  return decorate(res);
}

async function grantOrRefusal(
  check: () => Promise<AccessResolution>,
  refuse: (res: Response) => Response,
): Promise<VisitorGrant | Response> {
  const access = await check();
  return access.kind === "allow" ? access.grant : refuse(access.response);
}

async function grantOrMissingObject(
  c: Context<AppEnv>,
  asset: AssetMetadata,
  check: () => Promise<AccessResolution>,
): Promise<VisitorGrant | Response> {
  const access = await check().catch((err: unknown) => {
    console.error(err);
    return null;
  });
  if (access?.kind === "allow") return access.grant;
  if (accessModeOf(asset) !== "password") return missingObject(c);
  if (!passwordCheckRan(access)) await decoyPasswordCheck(c.req.header("Authorization") ?? null);
  return missingObjectResponse();
}

/** Does the work of refusing a password asset, so response time does not tell the cases apart. */
async function missingObject(c: Context<AppEnv>): Promise<Response> {
  await c.get("metadata").findProtection(c.req.param("id")!).catch((err: unknown) => console.error(err));
  await decoyPasswordCheck(c.req.header("Authorization") ?? null);
  return missingObjectResponse();
}

function passwordCheckRan(access: AccessResolution | null): boolean {
  return access?.kind === "challenge" && access.response.status === 401;
}

const stringHeader = (description: string) => ({ description, schema: { type: "string" as const } });
const nosniff = { "X-Content-Type-Options": stringHeader("`nosniff`, on every `/files` response") };
const corsHeaders = {
  "Access-Control-Allow-Origin": stringHeader("`*`, or the request's `Origin` for a cookie-authorized read from Serve's own origin or one listed in `CREDENTIALED_ORIGINS`"),
  "Access-Control-Allow-Credentials": stringHeader("`true`, only alongside an echoed `Origin`"),
  "Access-Control-Expose-Headers": stringHeader("`WWW-Authenticate, Retry-After`, on every `/files` response"),
  Vary: stringHeader("`Accept-Encoding` for a gzip-stored file; `Cookie, Authorization, Origin` for a password asset; `Authorization, X-Serve-Token, Origin` for a restricted asset"),
};
const fileHeaders = {
  ...nosniff,
  ...corsHeaders,
  "Content-Type": stringHeader("Stored content type of the file (image/webp for thumbnails)"),
  "Content-Length": stringHeader("Body length in bytes. Omitted when a gzip-stored file is decompressed and its original size is unknown"),
  "Content-Encoding": stringHeader("`gzip` when a gzip-stored file is passed through to a client that accepts gzip"),
  "Content-Disposition": stringHeader("`inline; filename=\"<name>\"` on a site host, and on the apex for an inline type (images, text/plain, text/csv, JSON, GeoJSON, glTF, vector tiles, octet-stream, MP4/WebM, MP3/Ogg); `attachment; filename=\"<name>\"` for every other type. Not sent on thumbnails"),
  "Content-Security-Policy": stringHeader("`sandbox` on every `attachment` response"),
  ETag: stringHeader("The stored object's tag; weak (`W/`) when a gzip-stored file is decompressed"),
  "X-Content-SHA256": stringHeader("SHA-256 (lowercase hex) of the stored object, as verified (ADR-017). Sent only when the response carries the uploaded object's own bytes (whole, as a `Range` slice of them, or gzip passed through) and their hash is verified; not sent while an upload is `pending`, once its bytes were replaced through its upload URL, or for extracted archive entries, decompressed bodies, thumbnails or a `404.html` page. Exposed to cross-origin scripts"),
  "Accept-Ranges": stringHeader("`bytes`. Not sent on gzip pass-through responses or thumbnails"),
  "Cache-Control": stringHeader("`public, max-age=31536000, immutable` at a version-ID URL; `public, max-age=0, must-revalidate` at an asset-ID URL, at a version-ID URL while the upload's declared hash is still being checked, at the URLs of version 0 until 24 hours after the upload, and at a version-ID URL for the files of an archive until an extraction has completed, and for the archive itself too where the version was uploaded before 2026-11-08. A password or restricted asset gets `private` in place of `public`. A delivery token caps `max-age` at its remaining life and keeps `immutable` only at a version-ID URL"),
  "Cross-Origin-Resource-Policy": stringHeader("`same-origin` on a cookie-authorized read"),
  "Referrer-Policy": stringHeader("`no-referrer` on a read authorized by a delivery token"),
};
const jsonError = (description: string) => ({
  description,
  headers: { ...nosniff, ...corsHeaders },
  content: { "application/json": { schema: resolver(errorResponseSchema) } },
});

const archiveRedirect = (description: string) => ({
  description,
  headers: { ...nosniff, ...corsHeaders, Location: stringHeader("Target path on the same origin") },
});

// `/:id` and `/:id/` serve an archive's index.html; only the path form is documented.
fileRoutes.on("GET", ["/:id", "/:id/"], serveRoute);
fileRoutes.get(FILE_PATH,
  describeRoute({
    tags: ["Files"],
    summary: "Download a file",
    description: [
      "Permalink for an asset's file. `id` is an asset ID (serves the active version, or the latest when none is set) or a version ID (serves that version).",
      "",
      "A single file answers at any valid `path`. For an archive, `path` names the archive itself or an entry inside it and may contain `/`. A zip entry is served from the original as soon as the upload completes, before extraction.",
      "For a single file, `_thumbs/{size}.webp` or `?thumb={size}` on any path serves a generated WebP thumbnail. Archives keep their own `_thumbs/` paths and `thumb` queries.",
      "",
      "Gzip-stored files are sent as-is with `Content-Encoding: gzip` when the request has `Accept-Encoding: gzip` and no `Range`; otherwise they are decompressed on the fly. A `Range` that starts more than 64 MiB in, or whose `If-Range` does not hold, counts as none here.",
      "",
      "Conditional requests: every file and thumbnail carries an `ETag`. An `If-Match` that does not name it as a strong tag answers `412`, and an `If-None-Match` that matches it answers `304` with no body. `If-Modified-Since` is ignored: no `Last-Modified` is sent.",
      "`Range` takes one `bytes` range, `bytes=<first>-`, `bytes=<first>-<last>` or the suffix `bytes=-<n>`. A first byte at or past the end answers `416`; a malformed or inverted range, another unit or several ranges are ignored and the full file is returned with `200`, as is any range on a gzip-stored file whose original size is unknown, and a range that starts more than 64 MiB into a gzip-stored file, because gzip decodes only from its start. With `If-Range`, the range is honored only when its value is the file's current strong `ETag`; otherwise, and for every date and every gzip-stored file, the full file is returned with `200`.",
      "",
      "Here, on the shared origin, only types a browser shows without running script are `inline`; HTML, SVG, XML, JavaScript, PDF and every other type download as an `attachment` with `Content-Security-Policy: sandbox`. A hosted site renders on its site host only.",
      "",
      "A public asset needs no credentials. A password-protected asset accepts the viewer cookie the password form sets, or `Authorization: Basic` with the password (the username is ignored); without either it answers `401`, and repeated wrong passwords from one client answer `429`.",
      "A restricted asset accepts a delivery token from `POST /api/v1/assets/{id}/signed-urls`, as the `serve_token` query parameter or the `X-Serve-Token` header, when it names this asset, its version is unset or the one served, and its prefix covers the read. Serve matches the prefix against the source filename for a single file or thumbnail and against the decoded request path for an archive. Two different tokens answer `400`. A token that does not cover the read answers `403` unless a bearer is sent, which then decides.",
      "It also accepts `Authorization: Bearer <OIDC access token>` from a project member who holds `read_asset`, on the apex host only. Without a valid proof it answers `401`; a caller who may not read it gets `404`, the same answer as a missing asset. Its misses and redirects are `no-store`. Public and password assets ignore delivery tokens.",
      "CORS: `Access-Control-Allow-Origin: *`, except that a cookie-authorized read from Serve's own origin or one in `CREDENTIALED_ORIGINS` gets its `Origin` echoed with `Access-Control-Allow-Credentials: true`.",
    ].join("\n"),
    // Public and password assets need none of these; a restricted asset needs
    // one. The password proofs are described above.
    security: [{}, { serveTokenQuery: [] }, { serveTokenHeader: [] }, { bearerAuth: [] }],
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" }, description: "Asset ID or version ID" },
      { name: "path", in: "path", required: true, schema: { type: "string" }, description: "Filename, or a path inside an extracted archive (may contain `/`, sent raw or escaped as `%2F`). Decoded once; a `.` or `..` segment, a backslash, NUL, or a `%2F` left after decoding answers 400" },
      { name: "thumb", in: "query", required: false, schema: { type: "string" }, description: "Archives accept any value. For a single file, choose `xs`, `sm`, `md` or `lg` for the WebP thumbnail. Any other value returns 400 after access is granted." },
      { name: "Range", in: "header", required: false, schema: { type: "string", pattern: "^bytes=(\\d+-\\d*|-\\d+)$" }, description: "Single byte range, `bytes=<start>-`, `bytes=<start>-<end>` or `bytes=-<n>` for the last n bytes. Multi-range forms are ignored" },
      { name: "Accept-Encoding", in: "header", required: false, schema: { type: "string" }, description: "If it accepts `gzip`, gzip-stored files are passed through compressed when there is no `Range`" },
      { name: "If-Match", in: "header", required: false, schema: { type: "string" }, description: "One or more entity tags, or `*`. Compared strongly against the `ETag`; no match answers `412`" },
      { name: "If-None-Match", in: "header", required: false, schema: { type: "string" }, description: "One or more entity tags, or `*`. Compared weakly against the `ETag`; a match answers `304`" },
    ],
    responses: {
      200: {
        description: "File content",
        headers: fileHeaders,
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      206: {
        description: "Partial content for a `Range` request",
        headers: {
          ...fileHeaders,
          "Content-Range": stringHeader("`bytes <start>-<end>/<total>`"),
        },
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      301: archiveRedirect("A directory without its trailing slash, or a permanent redirect from the archive's `_redirects` rules"),
      302: archiveRedirect("Temporary redirect from the archive's `_redirects` rules"),
      307: archiveRedirect("Temporary redirect preserving the method"),
      308: archiveRedirect("Permanent redirect preserving the method"),
      304: {
        description: "`If-None-Match` matched the current `ETag`. No body",
        headers: {
          ...nosniff,
          ...corsHeaders,
          ETag: fileHeaders.ETag,
          "Cache-Control": fileHeaders["Cache-Control"],
          "Content-Disposition": fileHeaders["Content-Disposition"],
        },
      },
      412: {
        description: "`If-Match` named no current strong `ETag`. No body",
        headers: { ...nosniff, ...corsHeaders, "Cache-Control": stringHeader("`no-store`") },
      },
      416: {
        description: "The range starts at or past the end of the file. No body",
        headers: { ...nosniff, ...corsHeaders, "Content-Range": stringHeader("`bytes */<size>`") },
      },
      400: jsonError("Invalid path or thumbnail size, or two different delivery tokens on a restricted asset"),
      401: {
        description: "Password-protected asset and no valid cookie or Basic password: a browser navigation (`Accept: text/html`) gets the password page and no `WWW-Authenticate`, every other request gets JSON and the Basic challenge. Restricted asset and no valid token or bearer: JSON for every request, browser navigations included",
        headers: {
          ...nosniff,
          ...corsHeaders,
          "WWW-Authenticate": stringHeader("Password: `Basic realm=\"reearth-serve\", charset=\"UTF-8\"`, on the JSON form only. Restricted: `Bearer, ServeToken`, or `ServeToken` on a site host"),
          "Cache-Control": stringHeader("`no-store`"),
        },
        content: {
          "application/json": { schema: resolver(errorResponseSchema) },
          "text/html": { schema: { type: "string" } },
        },
      },
      403: jsonError("A delivery token for this restricted asset that does not cover the path or the version, and no bearer"),
      404: {
        description: "Asset, file, or thumbnail not found, or a restricted asset the bearer's caller may not read. An archive with a root `404.html` answers with that page instead",
        headers: { ...nosniff, ...corsHeaders },
        content: {
          "application/json": { schema: resolver(errorResponseSchema) },
          "text/html": { schema: { type: "string" } },
        },
      },
      429: {
        ...jsonError("Too many wrong passwords for this asset, from this client or from all clients together; wait for `Retry-After`"),
        headers: { ...nosniff, ...corsHeaders, "Retry-After": stringHeader("Seconds until the window rolls over") },
      },
      501: jsonError("The zip entry is encrypted, or compressed with a method other than store and deflate"),
      502: jsonError("The zip entry's bytes do not match its central directory: a contradicting local header, or sizes and offsets that do not fit the file"),
      503: {
        ...jsonError("The asset is password-protected but the deployment has no `SIGNING_SECRET`, or its protection is misconfigured; or the password attempt could not be counted, so it was not checked; or the authorization service is unavailable for a restricted read; or the file was replaced while a range of it was read"),
        headers: { ...nosniff, ...corsHeaders, "Retry-After": stringHeader("`5`, when the authorization service is unavailable or the attempt could not be counted; `1`, when the file was replaced") },
      },
    },
  }),
  serveRoute,
);

async function preconditionFailed(file: { body: ReadableStream }): Promise<Response> {
  await file.body.cancel().catch(() => {});
  return new Response(null, { status: 412, headers: { "Cache-Control": "no-store" } });
}

async function serveThumbnail(
  storage: FileStorage,
  asset: { id: string },
  version: { id: string; version: number } | null,
  size: ThumbnailSize,
  cacheControl: string,
  { ifMatch, ifNoneMatch }: Pick<ReadConditions, "ifMatch" | "ifNoneMatch">,
): Promise<Response> {
  const filename = thumbnailFilename(size);
  const key = version && !isOriginal(version)
    ? versionThumbKey(asset.id, version.id, filename)
    : legacyThumbKey(asset.id, filename);
  const file = await storage.get(key, undefined);
  if (!file) {
    // A thumbnail is derived from the asset, so it follows the asset's mode
    // (ADR-014 §1): protected assets get `private` here too.
    const scope = cacheControl.split(",")[0];
    return new Response(JSON.stringify({ error: "Thumbnail not available" }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": `${scope}, max-age=30` },
    });
  }

  currentTimes()?.isAbout({ file: "thumbnail" });
  const headers = new Headers({ "Content-Type": THUMBNAIL_CONTENT_TYPE, "Cache-Control": cacheControl });
  const etag = representationEtag(file.etag, { transformed: false });
  if (etag) headers.set("ETag", etag);
  if (!ifMatchHolds(ifMatch, etag)) return preconditionFailed(file);
  if (etag && etagMatches(ifNoneMatch, etag)) {
    await file.body.cancel().catch(() => {});
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(file.size));
  return new Response(file.body, { status: 200, headers });
}

interface ReadConditions {
  range: RangeRequest | null;
  rangeHeader: string | undefined;
  ifRange: string | undefined;
  clientAcceptsGzip: boolean;
  ifMatch: string | undefined;
  ifNoneMatch: string | undefined;
}

/** `q=0` refuses a coding (RFC 9110 §12.4.2). */
function acceptsGzip(acceptEncoding: string): boolean {
  return acceptEncoding.toLowerCase().split(",").some((item) => {
    const [coding, ...params] = item.split(";").map((part) => part.trim());
    return (coding === "gzip" || coding === "x-gzip") && !params.some((param) => /^q=0(\.0*)?$/.test(param));
  });
}

function conditionsOf(request: Request): ReadConditions {
  const rangeHeader = request.headers.get("Range") ?? undefined;
  return {
    range: parseRange(rangeHeader),
    rangeHeader,
    ifRange: request.headers.get("If-Range") ?? undefined,
    clientAcceptsGzip: acceptsGzip(request.headers.get("Accept-Encoding") ?? ""),
    ifMatch: request.headers.get("If-Match") ?? undefined,
    ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
  };
}

interface ServeOptions extends ReadConditions {
  cacheControl: string;
  siteHost: boolean;
  quotedEtag?: string;
  /** Which bytes of a gzip-stored file `quotedEtag` names. The others go out under its weak form. */
  quotedEtagNames?: "stored" | "decoded";
  storedEncoding: "label" | "omit";
  /** What a range past `MAX_DECODED_BEFORE_RANGE` gets: its part, or the whole file. */
  farRange: "part" | "whole";
}

const SERVICE_GRANT: ServiceGrant = { proof: "service" };

export interface DeliveryTarget {
  notModified?: boolean;
  object: OpenObject;
  quotedEtag: string;
  farRange: ServeOptions["farRange"];
}

/**
 * An object goes out under `quotedEtag`, so that is what `If-Range` must name,
 * and not the tag its bytes have in storage. With an `If-Range`, bytes that are
 * decoded to be sent always go out whole, which is a right answer to any range.
 */
async function locateSentAs(object: OpenObject, quotedEtag: string, { range, ifRange }: ReadConditions): Promise<Lookup> {
  if (ifRange === undefined) return object.locate({ range, ifRange });
  if (range && ifRangeHolds(ifRange, quotedEtag)) {
    const located = await object.locate({ range, ifRange: undefined });
    if (!located || isRefused(located) || located.contentEncoding !== "gzip") return located;
    await located.file.body.cancel().catch(() => {});
  }
  return object.locate({ range: null, ifRange: undefined });
}

export async function deliverObject(request: Request, { object, quotedEtag, farRange, notModified }: DeliveryTarget): Promise<Response | null> {
  // GCS answers an object stored as gzip whole whatever the Range (decompressive transcoding), and its clients expect that.
  const conditions = { ...conditionsOf(request), ...(object.info.contentEncoding === "gzip" && { range: null, rangeHeader: undefined }) };
  const located = await locateSentAs(object, quotedEtag, conditions);
  if (!located) return null;
  if (isRefused(located)) return Response.json({ error: located.error }, { status: located.refused, headers: { "Cache-Control": "no-store" } });
  const policy = deliveryPolicy(SERVICE_GRANT, toUnixSeconds(Date.now()));
  const res = await sendLocated(located, {
    ...conditions,
    ...(notModified && { ifMatch: undefined, ifNoneMatch: "*" }),
    cacheControl: cacheControlFor({ pinned: false, contentType: sentMediaType(located.mediaType) }, policy),
    siteHost: false,
    quotedEtag,
    // An archive entry is stored compressed, which its metadata does not say: size and hash are those of its decoded bytes.
    quotedEtagNames: object.info.contentEncoding === "gzip" ? "stored" : "decoded",
    storedEncoding: "label",
    farRange,
  });
  if (res.status === 404) return null;
  res.headers.set("X-Content-Type-Options", "nosniff");
  return bodyless(request, res);
}

/** An object of a bucket's upstream that anyone may read, under the rules of a public `/files` response. */
export async function deliverUpstream(request: Request, { locate }: UpstreamHit): Promise<Response> {
  const conditions = conditionsOf(request);
  const located = await locate(conditions);
  const policy = deliveryPolicy({ proof: "none" }, toUnixSeconds(Date.now()));
  const res = !located ? missingObjectResponse()
    : isRefused(located) ? Response.json({ error: located.error }, { status: located.refused, headers: { "Cache-Control": "no-store" } })
    : await sendLocated(located, {
      ...conditions,
      cacheControl: cacheControlFor({ pinned: false, contentType: sentMediaType(located.mediaType) }, policy),
      siteHost: false,
      storedEncoding: "omit",
      farRange: "whole",
    });
  addVary(res.headers, ...policy.vary);
  applyCors(res.headers, { proof: policy.proof, origin: request.headers.get("Origin"), trustedOrigins: [] });
  res.headers.set("X-Content-Type-Options", "nosniff");
  return bodyless(request, res);
}

/** Dropping the body of a HEAD unread would leave a read of a remote store open. */
async function bodyless(request: Request, res: Response): Promise<Response> {
  if (request.method !== "HEAD") return res;
  await res.body?.cancel().catch(() => {});
  return new Response(null, res);
}

/** The stored file is at fault, not the request: nothing the client changes will help. */
function undecodableResponse(): Response {
  return new Response(JSON.stringify({ error: "The stored file could not be read and decoded" }), {
    status: 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** The most that is decoded only to be skipped, for a reader who needs no credentials. */
export const MAX_DECODED_BEFORE_RANGE = 64 * 1024 * 1024;

/** Gzip decodes only from its start, so a range costs everything before it. RFC 9110 §14.2 lets a server ignore any range. */
function startsTooFarIn(range: RangeRequest | null, { originalSize }: Located): boolean {
  if (originalSize === "unknown") return false;
  const part = resolveRange(range, originalSize);
  return part.kind === "part" && part.offset > MAX_DECODED_BEFORE_RANGE;
}

function changedWhileReadResponse(): Response {
  return new Response(JSON.stringify({ error: "The file changed while it was read. Ask again" }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "1" },
  });
}

async function sendLocated(located: Located, opts: ServeOptions): Promise<Response> {
  const { file, rangeRead, mediaType, contentEncoding, displayName, originalSize } = located;
  currentTimes()?.isAbout({ file: located.from });
  const { clientAcceptsGzip } = opts;
  const isGzipStored = contentEncoding === "gzip";
  // A part of a gzip-stored file is cut from its decoded bytes, whose ETag is weak.
  const rangeEtag = isGzipStored ? undefined : opts.quotedEtag ?? representationEtag(file.etag, { transformed: false });
  const isTooFar = isGzipStored && opts.farRange === "whole" && startsTooFarIn(opts.range, located);
  const honorsRange = ifRangeHolds(opts.ifRange, rangeEtag) && !isTooFar;
  const { range, rangeHeader } = honorsRange ? opts : { range: null, rangeHeader: undefined };
  // Pass the stored gzip bytes through untouched when the client can take
  // them and asked for the whole file; every other path decodes.
  const passthrough = isGzipStored && clientAcceptsGzip && !rangeHeader;

  const sentDecoded = isGzipStored && !passthrough;
  const etag = opts.quotedEtag !== undefined && opts.quotedEtagNames === "decoded"
    ? representationEtag(opts.quotedEtag, { transformed: passthrough })
    : representationEtag(opts.quotedEtag ?? file.etag, { transformed: sentDecoded });

  const common: Record<string, string> = {
    "Cache-Control": opts.cacheControl,
    ...contentHeaders(mediaType, displayName, opts.siteHost),
  };
  if (etag) common["ETag"] = etag;
  // The verified hash (ADR-017 §2) describes the stored bytes, so it is sent
  // only when those are what goes out — whole, or as a `Range` slice of them.
  // A decompressed body is a different byte sequence and gets no hash.
  const contentSha256 = located.sha256 && (!isGzipStored || passthrough) ? located.sha256 : undefined;
  // The body differs by Accept-Encoding whenever gzip is on disk.
  if (isGzipStored) common["Vary"] = "Accept-Encoding";

  if (!ifMatchHolds(opts.ifMatch, etag)) return preconditionFailed(file);
  if (etag && etagMatches(opts.ifNoneMatch, etag)) {
    await file.body.cancel().catch(() => {});
    return new Response(null, { status: 304, headers: common });
  }

  const unsatisfiable = async (size: number) => {
    await file.body.cancel().catch(() => {});
    return new Response(null, { status: 416, headers: { ...common, "Content-Range": `bytes */${size}` } });
  };

  // --- Non-gzip file ---
  if (!isGzipStored) {
    const headers: Record<string, string> = { ...common, "Accept-Ranges": "bytes" };
    if (contentSha256) headers[CONTENT_SHA256_HEADER] = contentSha256;
    const labelled = opts.storedEncoding === "label" && contentEncoding !== undefined && contentEncoding !== "identity";
    if (labelled) headers["Content-Encoding"] = contentEncoding;
    // The body is already in that encoding; see the passthrough below.
    const asStored = (body: ReadableStream<Uint8Array> | null, status: number) =>
      new Response(body, { status, headers, ...(labelled && { encodeBody: "manual" }) } as ResponseInit);
    const part = resolveRange(range, file.size);
    if (part.kind === "unsatisfiable") return unsatisfiable(file.size);
    if (part.kind === "part") {
      let rangedFile = rangeRead && !file.range ? { ...file, range: { offset: 0, length: file.size, totalSize: file.size } } : file;
      const held = rangedFile.range;
      if (rangeRead && (held?.offset !== part.offset || held.length !== part.length)) {
        // Which bytes these are was not known before the first read. The range
        // itself is a second, bounded read.
        await file.body.cancel().catch(() => {});
        const reread = await rangeRead({ offset: part.offset, length: part.length });
        if (!reread) {
          return new Response(JSON.stringify({ error: "File not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        // The object was replaced between the two reads. Its size, type and tag
        // are those of the first one, so none of them may go out with this body.
        if (reread.etag !== file.etag) {
          await reread.body.cancel().catch(() => {});
          return changedWhileReadResponse();
        }
        rangedFile = reread;
      }
      if (rangedFile.range) {
        const { offset, length, totalSize } = rangedFile.range;
        headers["Content-Range"] = `bytes ${offset}-${offset + length - 1}/${totalSize}`;
        headers["Content-Length"] = String(length);
        return asStored(rangedFile.body, 206);
      }
      return asStored(rangedFile.body, 200);
    }

    headers["Content-Length"] = String(file.size);
    return asStored(file.body, 200);
  }

  // --- Gzip-stored + client accepts gzip + no range → pass through ---
  if (passthrough) {
    const headers = {
      ...common,
      "Content-Encoding": "gzip",
      "Content-Length": String(file.size),
      ...(contentSha256 && { [CONTENT_SHA256_HEADER]: contentSha256 }),
    };
    // encodeBody "manual" tells the runtime the body is ALREADY gzip. The
    // default ("automatic") treats the body as plain and re-encodes per
    // Content-Encoding, so the edge stripped the header and shipped raw
    // gzip bytes to clients — XML/GeoJSON downloads arrived as binary
    // garbage for any client whose Accept-Encoding didn't surface here.
    return new Response(file.body, {
      status: 200,
      headers,
      encodeBody: "manual",
    } as ResponseInit);
  }

  // --- Gzip-stored: decompress ---
  const headers: Record<string, string> = { ...common, "Accept-Ranges": "bytes" };
  if (originalSize === "unknown") {
    const whole = await startDecompressing(file.body);
    return whole ? new Response(whole, { status: 200, headers }) : undecodableResponse();
  }
  const part = resolveRange(range, originalSize);
  if (part.kind === "unsatisfiable") return unsatisfiable(originalSize);
  const decompressed = await startDecompressing(file.body);
  if (!decompressed) return undecodableResponse();

  if (part.kind === "whole") {
    headers["Content-Length"] = String(originalSize);
    return new Response(withLengthOnceEnded(decompressed, originalSize), { status: 200, headers });
  }

  headers["Content-Range"] = `bytes ${part.offset}-${part.offset + part.length - 1}/${originalSize}`;
  headers["Content-Length"] = String(part.length);
  return new Response(withLength(sliceStream(decompressed, part.offset, part.length, originalSize), part.length), { status: 206, headers });
}

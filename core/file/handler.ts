import { Hono, type Context } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import type { AppEnv, DeliveryHost } from "../types";
import { startDecompressing } from "../asset/compression";
import type { AssetMetadata, AssetVersion, StoredFile } from "../asset/model";
import type { FileStorage } from "../asset/repository";
import { resolveAssetVersion } from "../asset/usecase";
import { mayShareAssetPrefix, type ResolvedAsset } from "../asset/usecase/resolve-version";
import type { OpenObject } from "../compat/layer";
import { missingObjectResponse } from "./missing-object";
import { legacyThumbKey, versionThumbKey } from "../asset/usecase/shared";
import { cacheControlFor, etagMatches, representationEtag, thumbnailCacheControl, type CachePolicy } from "./caching";
import { addVary, applyCors, preflightResponse, type CorsPolicy } from "./cors";
import { contentHeaders } from "./disposition";
import { readStoredType, sentMediaType, type StoredType } from "./media-type";
import { handleAuthSubmit } from "../access/form";
import { accessModeOf, AUTH_PATH_SEGMENT, resolveAccess, type AccessDeps, type AccessResolution } from "../access/resolve";
import { decoyPasswordCheck } from "../access/password";
import type { BearerDecision } from "../access/restricted";
import { deliveryPolicy, type ServiceGrant, type VisitorGrant } from "../access/grant";
import { readDeliveryRequest } from "../access/request";
import { toUnixSeconds, type AssetPath } from "../access/token";
import type { VerifiedCaller } from "../auth/types";
import { accessCtx, authorizeAsset, deniedResponse } from "../auth/access";
import { enterCaller, tenancyErrorResponse } from "../tenancy/middleware";
import { UnknownAccountError } from "../tenancy/port";
import { SITE_PREVIEW_HEADER, type SitePreview } from "../site/middleware";
import { hostingFor, isControlFile } from "../site/hosting";
import {
  applySiteHeaders, siteRedirect, siteRedirectResponse, targetFilePath,
} from "./site-routing";
import { errorResponseSchema } from "../../shared";
import { parseRange, resolveRange, sliceStream, type RangeRequest } from "./stream";
import {
  THUMBNAIL_SIZES,
  isThumbnailSize,
  thumbnailFilename,
  THUMBNAIL_CONTENT_TYPE,
  type ThumbnailSize,
} from "../thumbnail/sizes";

const INDEX_FILE = "index.html";
const NOT_FOUND_FILE = "404.html";

/**
 * Does this missing path name a file rather than a client-side route?
 *
 * A 200 HTML body in place of a missing `.js` chunk, `.json` manifest or
 * `.b3dm` tile is worse than the 404 it replaces: a bundler's dynamic import
 * fails with a syntax error and a 3D Tiles viewer tries to parse HTML as a tile.
 * SPA routes, by contrast, are extensionless (`/about`, `/map/harbor`) or end
 * in a slash. So the fallback is withheld from anything whose last segment ends
 * in a short, file-like extension.
 *
 * This is a refinement of ADR-013 C1, which described the fallback without it.
 * The `404.html` branch is unaffected — it answers *with* status 404, so it
 * cannot mislead a loader the way a 200 can.
 */
export function looksLikeAssetPath(filePath: string): boolean {
  return /\.[a-z0-9]{1,8}$/.test(filePath.toLowerCase());
}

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
 * One storage layout an asset's bytes may live under. Versioned assets use
 * `assets/{asset}/v/{version}/…`; assets that predate ADR-005 use
 * `assets/{asset}/…`. The two differ only in prefix and in where the main
 * file's HTTP metadata comes from, so the delivery code works against this
 * shape and never against the raw asset/version rows.
 */
interface Layout {
  archive: boolean;
  /** Filename of the uploaded object (the archive itself for archive assets). */
  filename: string;
  mainKey: string;
  /** Storage key of an extracted entry. Only meaningful when `archive`. */
  entryKey(path: string): string;
  contentType: string;
  contentEncoding?: string;
  originalSize?: number;
}

function versionedLayout(asset: AssetMetadata, version: AssetVersion): Layout {
  const prefix = `assets/${asset.id}/v/${version.id}`;
  return {
    archive: version.type === "archive",
    filename: version.filename,
    mainKey: `${prefix}/${version.filename}`,
    entryKey: (path) => `${prefix}/files/${path}`,
    contentType: version.contentType,
    contentEncoding: version.contentEncoding,
    originalSize: version.originalSize,
  };
}

function legacyLayout(asset: AssetMetadata): Layout {
  const prefix = `assets/${asset.id}`;
  return {
    archive: asset.type === "archive",
    filename: asset.filename,
    mainKey: `${prefix}/${asset.filename}`,
    entryKey: (path) => `${prefix}/files/${path}`,
    contentType: asset.contentType,
    contentEncoding: asset.contentEncoding,
    originalSize: asset.originalSize,
  };
}

interface Located {
  key: string;
  file: StoredFile;
  mediaType: StoredType;
  contentEncoding?: string;
  displayName: string;
  originalSize: OriginalSize;
}

/** The decompressed size of a gzip-stored file, which a file extracted from an archive never records. */
type OriginalSize = number | "unknown";

const originalSizeOf = (recorded: number | undefined): OriginalSize => recorded || "unknown";

/**
 * Map a request path onto an object in one layout.
 *
 * - Empty path or trailing slash → the directory's `index.html` (archives) or
 *   the uploaded file itself (single-file assets).
 * - The archive's own filename → the archive.
 * - Anything else on an archive → the extracted entry at that path.
 * - Anything else on a single-file asset → the uploaded file. The path after
 *   the ID has never been checked for single-file assets, and links in the
 *   wild depend on that.
 */
async function locate(storage: FileStorage, layout: Layout, filePath: string): Promise<Located | null> {
  const wantsDirectory = filePath === "" || filePath.endsWith("/");

  if (!layout.archive) {
    const file = await storage.get(layout.mainKey);
    if (!file) return null;
    return {
      key: layout.mainKey,
      file,
      mediaType: readStoredType(layout.contentType),
      contentEncoding: layout.contentEncoding,
      displayName: layout.filename,
      originalSize: originalSizeOf(layout.originalSize),
    };
  }

  if (!wantsDirectory && filePath === layout.filename) {
    const file = await storage.get(layout.mainKey);
    if (!file) return null;
    return {
      key: layout.mainKey,
      file,
      mediaType: readStoredType(layout.contentType),
      contentEncoding: layout.contentEncoding,
      displayName: layout.filename,
      originalSize: originalSizeOf(layout.originalSize),
    };
  }

  const entryPath = wantsDirectory ? `${filePath}${INDEX_FILE}` : filePath;
  const key = layout.entryKey(entryPath);
  const file = await storage.get(key);
  if (!file) return null;
  return {
    key,
    file,
    mediaType: readStoredType(file.contentType),
    contentEncoding: file.contentEncoding,
    displayName: entryPath.split("/").pop() || entryPath,
    originalSize: "unknown",
  };
}

function layoutsWithLegacyFallback(resolved: ResolvedAsset): Layout[] {
  const { asset, version } = resolved;
  const own = exactLayoutOf(resolved);
  return version && mayShareAssetPrefix(version) ? [own, legacyLayout(asset)] : [own];
}

function exactLayoutOf({ asset, version }: ResolvedAsset): Layout {
  return version ? versionedLayout(asset, version) : legacyLayout(asset);
}

async function locateIn(storage: FileStorage, layouts: Layout[], path: string): Promise<Located | null> {
  for (const layout of layouts) {
    const located = await locate(storage, layout, path);
    if (located) return located;
  }
  return null;
}

/** True when `path` names a directory that has an index file, in any layout. */
async function hasIndex(storage: FileStorage, layouts: Layout[], path: string): Promise<boolean> {
  for (const layout of layouts) {
    if (!layout.archive) continue;
    if (await storage.head(layout.entryKey(`${path}/${INDEX_FILE}`))) return true;
  }
  return false;
}

/** Locate a file at the archive root, in whichever layout holds it. */
async function locateRootFile(
  storage: FileStorage,
  layouts: Layout[],
  name: string,
): Promise<Located | null> {
  for (const layout of layouts) {
    if (!layout.archive) continue;
    const found = await locate(storage, layout, name);
    if (found) return found;
  }
  return null;
}

/**
 * What an archive miss falls back to (ADR-013 C1), after the A1 lookup and the
 * directory-redirect probe have both missed.
 *
 * At most **one** extra storage read: `spa` is checked first and, when it is on
 * and the path is not file-shaped, `404.html` is never looked for. A hit costs
 * nothing new — this runs only on a miss.
 */
async function archiveFallback(
  storage: FileStorage,
  layouts: Layout[],
  filePath: string,
  spa: boolean,
): Promise<{ kind: "spa" | "notFound"; located: Located } | null> {
  if (!layouts.some((l) => l.archive)) return null;

  if (spa && !looksLikeAssetPath(filePath)) {
    const index = await locateRootFile(storage, layouts, INDEX_FILE);
    if (index) return { kind: "spa", located: index };
    return null;
  }

  const page = await locateRootFile(storage, layouts, NOT_FOUND_FILE);
  return page ? { kind: "notFound", located: page } : null;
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
function accessDeps(c: Context<AppEnv>, asset: AssetMetadata): AccessDeps {
  return {
    metadata: c.get("metadata"),
    kv: c.get("cache"),
    signingSecret: c.get("signingSecret"),
    // Set by the composition root when it builds the file-only site router, not
    // read from a header: a visitor cannot claim to be on a site host.
    siteHost: hostRules(c).siteAccess,
    verifyBearer: c.get("bearerVerifier"),
    tokens: c.get("deliveryTokens"),
    authorize: (caller) => authorizeBearer(c, asset, caller),
  };
}

/**
 * A verified bearer on a restricted asset (ADR-014 §5 step 3.2). The only
 * place `/files` binds a caller, so public and password reads never reach the
 * directory. Every refusal reads like a missing asset, as `deniedResponse`
 * does, except an outage, which the client should retry.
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
    return decision.ok ? { ok: true } : refuse(deniedResponse(c, decision, { notFound: "File not found" }));
  } catch (err) {
    if (err instanceof UnknownAccountError) return refuse(c.json({ error: "File not found" }, 404));
    const outage = tenancyErrorResponse(err as Error, c);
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
  const asset = await c.get("metadata").find(c.req.param("id"));
  if (!asset) return c.json({ error: "File not found" }, 404);
  const res = await handleAuthSubmit(asset, c.req.raw, accessDeps(c, asset));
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

// Preflight. It carries no credentials and proves nothing, so it is answered
// without an access check and without reading the asset (ADR-013 B7).
fileRoutes.on("OPTIONS", ["/:id", "/:id/", "/:id/:path{.+}"], (c) => preflightResponse(corsPolicy(c, null)));

// GET /files/:id                 — single-file asset, or an archive's index.html
// GET /files/:id/:filename       — serve single-file asset
// GET /files/:id/path/to/file    — serve extracted file from archive asset
// GET /files/:id/path/to/dir/    — serve path/to/dir/index.html
// HEAD is answered by Hono re-dispatching as GET and dropping the body.
async function serveRoute(c: Context<AppEnv, "/:id/:path{.+}">): Promise<Response> {
  const metadataStore = c.get("metadata");
  const versions = c.get("versions");
  const storage = c.get("storage");
  const id = c.req.param("id");

  // `serve_token` leaves the query here, before anything reads it, and the
  // storage key is built from the same parsed path a token is matched on
  // (ADR-014 §4).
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

  // Thumbnail dispatch (query parameter or _thumbs/ path).
  const thumb = detectThumbRequest(delivery.path, delivery.url.searchParams.get("thumb") ?? undefined);
  if (thumb === "invalid") return refuse(c.json({ error: "Invalid thumbnail size" }, 400));

  // Resolve asset + version
  const resolved = await resolveAssetVersion(metadataStore, versions, id);
  if (!resolved) {
    return rules.refusals === "missing-object" ? missingObject(c) : refuse(c.json({ error: "File not found" }, 404));
  }

  const { asset, version } = resolved;
  const filePath: AssetPath = rules.path === "own-file" ? (version?.filename ?? asset.filename) as AssetPath : delivery.path;

  // The access check (ADR-013 B7, ADR-014 §5), before any storage I/O and
  // before the thumbnail branch: a protected asset's thumbnail is as much of a
  // leak as its index page. Every refusal comes back as the resolution's own
  // response; only the CORS headers are added to it, so a browser fetch can
  // read the 401 rather than seeing an opaque network error.
  const check = () => resolveAccess(asset, {
    request: delivery.request,
    carry: delivery.carry,
    versionId: version?.id ?? null,
    // Both thumbnail forms stand for the file they were made from. Filenames
    // are single validated segments, so the name is already an asset path.
    matchPath: thumb ? (version?.filename ?? asset.filename) as AssetPath : filePath,
  }, accessDeps(c, asset));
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
  // Extracting such a version again changes what its URL answers.
  const immutable = pinned && !mayShareAssetPrefix(version);

  if (thumb) {
    return decorate(await serveThumbnail(storage, asset, version, thumb, pinned, policy));
  }

  const layouts = layoutsWithLegacyFallback(resolved);
  const servesSite = rules.siteFeatures && layouts.some((l) => l.archive);

  // `_headers` / `_redirects` (ADR-013 C3). The rules were parsed once, at
  // extraction time; this is all the request pays for them.
  const hosting = servesSite ? hostingFor(asset, version) : null;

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

  let located = await locateIn(storage, layouts, servePath);

  // Plain rules apply only to a path that is not a file — Netlify's shadowing
  // semantics — so they are consulted here, after the lookup missed and before
  // the directory probe and C1's fallbacks.
  if (!located && hosting) {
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
      located = await locateIn(storage, layouts, servePath);
    }
  }

  if (!located && !servesSite) return decorate(c.json({ error: "File not found" }, 404));
  if (!located) {
    // `/files/:id/docs` where `docs/index.html` exists: redirect to the slash
    // form so relative links inside the page resolve against the directory.
    // Path-only, so it never names a scheme a TLS-terminating proxy hid.
    if (servePath !== "" && !servePath.endsWith("/") && (await hasIndex(storage, layouts, servePath))) {
      return decorate(c.redirect(`${delivery.url.pathname}/${redirectSearch}`, 301));
    }

    // SPA fallback and `404.html` (ADR-013 C1). Both sit here: after the access
    // check, after the A1 lookup and after the directory-redirect probe, so a
    // protected asset is challenged before anything is served and a real
    // directory still redirects rather than rendering the app shell.
    const fallback = await archiveFallback(storage, layouts, servePath, asset.spa === true);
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
  }

  const res = await sendLocated(located, {
    ...conditionsOf(c.req.raw),
    cacheControl: cacheControlFor({ pinned: immutable, contentType: sentMediaType(located.mediaType) }, policy),
    storage,
    siteHost: rules.siteDisposition,
    storedEncoding: "omit",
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
  ETag: stringHeader("The stored object's tag; weak (`W/`) when a gzip-stored file is decompressed. Not sent on thumbnails"),
  "Accept-Ranges": stringHeader("`bytes`. Not sent on gzip pass-through responses or thumbnails"),
  "Cache-Control": stringHeader("`public, max-age=31536000, immutable` at a version-ID URL and for thumbnails; `public, max-age=0, must-revalidate` at an asset-ID URL. A password or restricted asset gets `private` in place of `public`. A delivery token caps `max-age` at its remaining life and keeps `immutable` only at a version-ID URL"),
  "Cross-Origin-Resource-Policy": stringHeader("`same-origin` on a cookie-authorized read"),
  "Referrer-Policy": stringHeader("`no-referrer` on a read authorized by a delivery token"),
};
const jsonError = (description: string) => ({
  description,
  headers: { ...nosniff, ...corsHeaders },
  content: { "application/json": { schema: resolver(errorResponseSchema) } },
});

// `/:id` and `/:id/` serve an archive's index.html; only the path form is documented.
fileRoutes.on("GET", ["/:id", "/:id/"], serveRoute);
fileRoutes.get("/:id/:path{.+}",
  describeRoute({
    tags: ["Files"],
    summary: "Download a file",
    description: [
      "Permalink for an asset's file. `id` is an asset ID (serves the active version, or the latest when none is set) or a version ID (serves that version).",
      "",
      "For a single-file asset `path` is its filename; for an extracted archive it is the entry path inside the archive and may contain `/`.",
      "`_thumbs/{size}.webp` (or `?thumb={size}` on any path) serves a generated WebP thumbnail.",
      "",
      "Gzip-stored files are sent as-is with `Content-Encoding: gzip` when the request has `Accept-Encoding: gzip` and no `Range`; otherwise they are decompressed on the fly.",
      "",
      "Conditional requests: every file carries an `ETag`, and an `If-None-Match` that matches it answers `304` with no body. `If-Modified-Since` is ignored: no `Last-Modified` is sent.",
      "`Range` takes one `bytes` range, `bytes=<first>-`, `bytes=<first>-<last>` or the suffix `bytes=-<n>`. A first byte at or past the end answers `416`; a malformed or inverted range, another unit or several ranges are ignored and the full file is returned with `200`, as is any range on a gzip-stored file whose original size is unknown.",
      "",
      "Here, on the shared origin, only types a browser shows without running script are `inline`; HTML, SVG, XML, JavaScript, PDF and every other type download as an `attachment` with `Content-Security-Policy: sandbox`. A hosted site renders on its site host only.",
      "",
      "A public asset needs no credentials. A password-protected asset accepts the viewer cookie the password form sets, or `Authorization: Basic` with the password (the username is ignored); without either it answers `401`, and repeated wrong passwords from one client answer `429`.",
      "A restricted asset accepts a delivery token from `POST /api/v1/assets/{id}/signed-urls`, as the `serve_token` query parameter or the `X-Serve-Token` header, when it names this asset, its version is unset or the one served, and its prefix covers `path` (for a thumbnail, the source filename). Two different tokens answer `400`. A token that does not cover the read answers `403` unless a bearer is sent, which then decides.",
      "It also accepts `Authorization: Bearer <OIDC access token>` from a project member who holds `read_asset`, on the apex host only. Without a valid proof it answers `401`; a caller who may not read it gets `404`, the same answer as a missing asset. Its misses and redirects are `no-store`. Public and password assets ignore delivery tokens.",
      "CORS: `Access-Control-Allow-Origin: *`, except that a cookie-authorized read from Serve's own origin or one in `CREDENTIALED_ORIGINS` gets its `Origin` echoed with `Access-Control-Allow-Credentials: true`.",
    ].join("\n"),
    // Public and password assets need none of these; a restricted asset needs
    // one. The password proofs are described above.
    security: [{}, { serveTokenQuery: [] }, { serveTokenHeader: [] }, { bearerAuth: [] }],
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" }, description: "Asset ID or version ID" },
      { name: "path", in: "path", required: true, schema: { type: "string" }, description: "Filename, or a path inside an extracted archive (may contain `/`, sent raw or escaped as `%2F`). Decoded once; a `.` or `..` segment, a backslash, NUL, or a `%2F` left after decoding answers 400" },
      { name: "thumb", in: "query", required: false, schema: { type: "string", enum: [...THUMBNAIL_SIZES] }, description: "Serve the WebP thumbnail of this size instead of the file. Any other value → 400" },
      { name: "Range", in: "header", required: false, schema: { type: "string", pattern: "^bytes=(\\d+-\\d*|-\\d+)$" }, description: "Single byte range, `bytes=<start>-`, `bytes=<start>-<end>` or `bytes=-<n>` for the last n bytes. Multi-range forms are ignored" },
      { name: "Accept-Encoding", in: "header", required: false, schema: { type: "string" }, description: "If it contains `gzip`, gzip-stored files are passed through compressed (non-Range requests only)" },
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
          "Content-Range": stringHeader("`bytes <start>-<end>/<total>`. Omitted when a gzip-stored file's original size is unknown"),
        },
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      301: {
        description: "A directory without its trailing slash; `Location` adds it. An archive's `_redirects` rules may also answer `302`, `307` or `308`",
        headers: { ...nosniff, ...corsHeaders, Location: stringHeader("The same path with a trailing slash") },
      },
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
      404: jsonError("Asset, file, or thumbnail not found, or a restricted asset the bearer's caller may not read. An archive with a root `404.html` answers with that page instead"),
      429: {
        ...jsonError("Too many wrong passwords from this client for this asset; wait for `Retry-After`"),
        headers: { ...nosniff, ...corsHeaders, "Retry-After": stringHeader("Seconds until the window rolls over") },
      },
      503: {
        ...jsonError("The asset is password-protected but the deployment has no `SIGNING_SECRET`, or its protection is misconfigured; or the authorization service is unavailable for a restricted read"),
        headers: { ...nosniff, ...corsHeaders, "Retry-After": stringHeader("`5`, when the authorization service is unavailable") },
      },
    },
  }),
  serveRoute,
);

async function serveThumbnail(
  storage: FileStorage,
  asset: { id: string },
  version: { id: string } | null,
  size: ThumbnailSize,
  pinned: boolean,
  policy: CachePolicy,
): Promise<Response> {
  const filename = thumbnailFilename(size);
  const key = version
    ? versionThumbKey(asset.id, version.id, filename)
    : legacyThumbKey(asset.id, filename);
  const file = await storage.get(key, undefined);
  // A thumbnail is derived from the asset, so it follows the asset's mode
  // (ADR-014 §1): protected assets get `private` here too.
  const scope = policy.private ? "private" : "public";
  if (!file) {
    return new Response(JSON.stringify({ error: "Thumbnail not available" }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": `${scope}, max-age=30` },
    });
  }

  return new Response(file.body, {
    status: 200,
    headers: {
      "Content-Type": THUMBNAIL_CONTENT_TYPE,
      "Content-Length": String(file.size),
      "Cache-Control": thumbnailCacheControl(pinned, policy),
    },
  });
}

interface ReadConditions {
  range: RangeRequest | null;
  rangeHeader: string | undefined;
  clientAcceptsGzip: boolean;
  ifNoneMatch: string | undefined;
}

function conditionsOf(request: Request): ReadConditions {
  const rangeHeader = request.headers.get("Range") ?? undefined;
  return {
    range: parseRange(rangeHeader),
    rangeHeader,
    clientAcceptsGzip: (request.headers.get("Accept-Encoding") ?? "").includes("gzip"),
    ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
  };
}

interface ServeOptions extends ReadConditions {
  cacheControl: string;
  storage: FileStorage;
  siteHost: boolean;
  quotedEtag?: string;
  storedEncoding: "label" | "omit";
}

const SERVICE_GRANT: ServiceGrant = { proof: "service" };

export interface DeliveryTarget {
  object: OpenObject;
  quotedEtag: string;
}

export async function deliverAsset(storage: FileStorage, request: Request, { object, quotedEtag }: DeliveryTarget): Promise<Response | null> {
  const layout = exactLayoutOf(object.resolved);
  const located = await locate(storage, layout, layout.filename);
  if (!located) return null;
  const policy = deliveryPolicy(SERVICE_GRANT, toUnixSeconds(Date.now()));
  const res = await sendLocated(located, {
    ...conditionsOf(request),
    // GCS answers a gzip object whole whatever the Range (decompressive transcoding), and its clients expect that.
    ...(located.contentEncoding === "gzip" && { range: null, rangeHeader: undefined }),
    cacheControl: cacheControlFor({ pinned: false, contentType: sentMediaType(located.mediaType) }, policy),
    storage,
    siteHost: false,
    quotedEtag,
    storedEncoding: "label",
  });
  if (res.status === 404) return null;
  res.headers.set("X-Content-Type-Options", "nosniff");
  return res;
}

/** The stored file is at fault, not the request: nothing the client changes will help. */
function undecodableResponse(): Response {
  return new Response(JSON.stringify({ error: "The stored file could not be read and decoded" }), {
    status: 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function sendLocated(located: Located, opts: ServeOptions): Promise<Response> {
  const { file, key, mediaType, contentEncoding, displayName, originalSize } = located;
  const { range, rangeHeader, clientAcceptsGzip, storage } = opts;
  const isGzipStored = contentEncoding === "gzip";
  // Pass the stored gzip bytes through untouched when the client can take
  // them and asked for the whole file; every other path decodes.
  const passthrough = isGzipStored && clientAcceptsGzip && !rangeHeader;

  const etag = opts.quotedEtag ?? representationEtag(file.etag, { transformed: isGzipStored && !passthrough });

  const common: Record<string, string> = {
    "Cache-Control": opts.cacheControl,
    ...contentHeaders(mediaType, displayName, opts.siteHost),
  };
  if (etag) common["ETag"] = etag;
  // The body differs by Accept-Encoding whenever gzip is on disk.
  if (isGzipStored) common["Vary"] = "Accept-Encoding";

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
    const labelled = opts.storedEncoding === "label" && contentEncoding !== undefined && contentEncoding !== "identity";
    if (labelled) headers["Content-Encoding"] = contentEncoding;
    // The body is already in that encoding; see the passthrough below.
    const asStored = (body: ReadableStream<Uint8Array> | null, status: number) =>
      new Response(body, { status, headers, ...(labelled && { encodeBody: "manual" }) } as ResponseInit);
    const part = resolveRange(range, file.size);
    if (part.kind === "unsatisfiable") return unsatisfiable(file.size);
    if (part.kind === "part") {
      // The first read fetched the whole object to learn its metadata; the
      // range itself is a second, bounded read.
      await file.body.cancel().catch(() => {});
      const rangedFile = await storage.get(key, { offset: part.offset, length: part.length });
      if (!rangedFile) {
        return new Response(JSON.stringify({ error: "File not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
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
    return new Response(decompressed, { status: 200, headers });
  }

  headers["Content-Range"] = `bytes ${part.offset}-${part.offset + part.length - 1}/${originalSize}`;
  headers["Content-Length"] = String(part.length);
  return new Response(sliceStream(decompressed, part.offset, part.length, originalSize), { status: 206, headers });
}

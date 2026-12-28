/**
 * `resolveAccess` — the one request-time access check on file delivery
 * (ADR-013 B7, ADR-014 §5).
 *
 * Until now `/files/…` was pure capability: knowing the asset ID granted the
 * bytes, and the handler carried a note saying not to add access checks. That
 * note becomes: **capability by default, access mode when the asset asks for
 * it.** `public` — every asset unless someone says otherwise — takes the same
 * path it always did and pays nothing: no second store read, no crypto, no
 * branch beyond one string comparison on a row the handler had already loaded.
 *
 * The check sits in front of *every* form of file URL, because it is called
 * from the one handler they all end in: `/files/{id}/…`, `{id}.serve…`,
 * `{versionId}.serve…`, `{name}.serve…`, `v{n}--name`, `latest--name`, custom
 * domains, thumbnails, ranges and `HEAD`. Protecting a named host while
 * `/files/{id}/` stayed open would be theatre — the ID is printed in every
 * `siteUrl` we hand out.
 *
 * ADR-014's `restricted` mode slots into the same switch and returns the same
 * union; its proofs live in `./restricted.ts`.
 */

import type { AssetMetadata } from "../asset/model";
import type { MetadataStore } from "../asset/repository";
import type { RequestLimits } from "../limits/port";
import { authCookieName, parseCookieHeader, verifyAuthCookie } from "./cookie";
import {
  basicChallengeResponse,
  looksLikeBrowserNavigation,
  noStoreHeaders,
  passwordPageResponse,
  attemptUnavailableResponse,
  rateLimitedResponse,
  signingSecretMissingResponse,
} from "./page";
import { attemptPassword } from "./attempt";
import { basicPassword } from "./password";
import { clientIp } from "./ratelimit";
import { resolveRestricted, type RestrictedDeps } from "./restricted";
import type { VisitorGrant } from "./grant";
import type { TokenCarry } from "./request";
import { toUnixSeconds, type AssetPath } from "./token";
import { originPath } from "../site/location";

/**
 * The asset's access mode.
 *
 * ADR-013 B7 calls the field `hosting.access`; ADR-014 §1 makes the flat
 * `access` canonical and says the two are the same field. Setting `password`
 * is limited to archive (site) assets on the write path
 * (`core/asset/usecase/set-access.ts`); everything below is written against
 * the mode alone.
 */
export type AccessMode = "public" | "password" | "restricted";

/** The mode of an asset, defaulting to `public` for every row that has none. */
export function accessModeOf(asset: Pick<AssetMetadata, "access">): AccessMode {
  return asset.access ?? "public";
}

/** The path segment the auth form posts to, under the asset's file prefix. */
export const AUTH_PATH_SEGMENT = "_serve/auth";

export interface AccessDeps extends Omit<RestrictedDeps, "siteHost"> {
  metadata: MetadataStore;
  /** Counts password attempts. */
  limits: RequestLimits;
  /** `SIGNING_SECRET`. Undefined ⇒ protected assets fail closed. */
  signingSecret: string | undefined;
  /**
   * True when the request arrived on a site host and was rewritten into
   * `/files/{id}/…` (ADR-013 B1).
   *
   * It comes from the context variable the composition root sets when it builds
   * the file-only router, never from a request header — the same discipline the
   * site middleware applies to `x-serve-site-preview`, which it deletes off
   * every incoming request before setting it. A visitor therefore cannot claim
   * to be on a site host and move the cookie's `Path` to `/`.
   */
  siteHost: boolean;
  /** The ID in the file URL: the asset's, or that of one of its versions. */
  urlId: string;
  /** Injectable clock, for tests. */
  now?: number;
}

export type AccessResolution =
  | { kind: "allow"; grant: VisitorGrant }
  | { kind: "challenge"; response: Response };

const ALLOW_PUBLIC: AccessResolution = { kind: "allow", grant: { proof: "none" } };

/** One read, as the access check sees it. */
export interface AccessRequest {
  /** With `serve_token` already stripped from its URL. */
  request: Request;
  carry: TokenCarry;
  versionId: string | null;
  /** The source filename for single files and thumbnails, otherwise the archive request path. */
  matchPath: AssetPath;
}

/**
 * Decide whether this request may read this asset's bytes.
 *
 * Called before any storage I/O, so a refused request costs one metadata read
 * (already spent resolving the asset) and never touches the object store.
 */
export async function resolveAccess(
  asset: AssetMetadata,
  read: AccessRequest,
  deps: AccessDeps,
): Promise<AccessResolution> {
  const mode = accessModeOf(asset);
  if (mode === "public") return ALLOW_PUBLIC;
  const { request, ...match } = read;
  if (mode === "restricted") {
    return resolveRestricted({
      ...match,
      assetId: asset.id,
      authorization: request.headers.get("Authorization"),
      now: toUnixSeconds(deps.now ?? Date.now()),
    }, deps);
  }

  const secret = deps.signingSecret;
  if (!secret) return { kind: "challenge", response: signingSecretMissingResponse() };

  const protection = await deps.metadata.findProtection(asset.id);
  if (!protection) {
    // The row says `password` but carries no hash: nothing could ever verify,
    // so serving the bytes would silently unprotect the asset.
    return { kind: "challenge", response: misconfiguredResponse() };
  }

  const now = deps.now ?? Date.now();

  // 1. The cookie. Pure computation — no store read, no PBKDF2 — which is why
  //    it is what a browsing visitor carries after one form submit.
  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const cookieOk = await verifyAuthCookie(secret, cookies[authCookieName(deps.siteHost)], {
    assetId: asset.id,
    passwordVersion: protection.version,
    now,
  });
  if (cookieOk) return { kind: "allow", grant: { proof: "cookie" } };

  // 2. `Authorization: Basic`, for a stateless tool (curl, QGIS, `file cp`)
  //    that keeps no cookie jar. The memo in `attemptPassword` keeps that
  //    from costing a PBKDF2 per request.
  const submitted = basicPassword(request.headers.get("Authorization"));
  if (submitted !== null) {
    const result = await attemptPassword({ limits: deps.limits, signingSecret: secret }, asset.id, protection, submitted, clientIp(request), now);
    if (result.kind === "ok") return { kind: "allow", grant: { proof: "basic" } };
    if (result.kind === "limited") {
      return { kind: "challenge", response: rateLimitedResponse(result.retryAfterSeconds, false) };
    }
    if (result.kind === "unavailable") return { kind: "challenge", response: attemptUnavailableResponse(false) };
  }

  // 3. Nothing valid: a page for a browser, the Basic challenge for everyone
  //    else. `401`, not `404` — protection hides the bytes, not the existence.
  return { kind: "challenge", response: challengeFor(request, deps.urlId, deps.siteHost) };
}

/** The `401` a request with no usable proof gets. */
export function challengeFor(request: Request, urlId: string, siteHost: boolean): Response {
  if (!looksLikeBrowserNavigation(request)) return basicChallengeResponse();
  return passwordPageResponse({
    action: authActionPath(urlId, siteHost),
    next: visitorPath(request, urlId, siteHost),
  });
}

function misconfiguredResponse(): Response {
  return new Response(JSON.stringify({ error: "asset protection is misconfigured" }), {
    status: 503,
    headers: { "Content-Type": "application/json", ...noStoreHeaders() },
  });
}

/**
 * Where the password form posts.
 *
 * On a site host the visitor's URL space is the asset's, so the endpoint is
 * `/_serve/auth`; the site middleware rewrites it to `/files/{id}/_serve/auth`
 * on the way in, which is the same route the apex form uses directly.
 */
export function authActionPath(urlId: string, siteHost: boolean): string {
  return siteHost ? `/${AUTH_PATH_SEGMENT}` : `/files/${urlId}/${AUTH_PATH_SEGMENT}`;
}

/**
 * The path as the *visitor's* browser sees it.
 *
 * On a site host that is the request path with the middleware's
 * `/files/{id}` rewrite taken back off, so the hidden `next` field — and the
 * `303` that follows it — point at `/docs/` rather than at
 * `{name}.serve…/files/{id}/docs/`.
 */
export function visitorPath(request: Request, urlId: string, siteHost: boolean): string {
  const url = new URL(request.url);
  const path = siteHost ? stripFilePrefix(url.pathname, urlId) : url.pathname;
  return `${path}${url.search}`;
}

function stripFilePrefix(pathname: string, urlId: string): string {
  const prefix = `/files/${urlId}`;
  if (!pathname.startsWith(prefix)) return pathname;
  return pathname.slice(prefix.length) || "/";
}

/**
 * `next`, but only when it is a path on this same origin.
 *
 * An open redirect on a login form is the classic phishing primitive: a link to
 * the real, trusted site that hands the visitor to an attacker's copy the
 * moment they type the password. `originPath` decides on the parsed value, and
 * whatever it refuses is replaced by the fallback.
 */
export function safeNextPath(value: unknown, fallback: string): string {
  return (typeof value === "string" ? originPath(value) : null) ?? fallback;
}

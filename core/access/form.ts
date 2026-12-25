/**
 * `POST …/_serve/auth` — the password form's endpoint (ADR-013 B7).
 *
 * On a site host the visitor posts to `/_serve/auth`; the site middleware
 * rewrites it into `/files/{id}/_serve/auth`, which is also the apex form's
 * own URL, so one route serves both. The route is registered ahead of the
 * catch-all file route and only for `POST`, which is what keeps an archive
 * containing a real file called `_serve/auth` from shadowing it: that file is
 * still served on `GET`, and no `POST` ever reaches file lookup.
 *
 * On success the response sets the cookie and `303`s back to where the visitor
 * was. `303`, not `302`: the method must become `GET`, or the browser would
 * re-POST the password to the page it lands on.
 */

import type { AssetMetadata } from "../asset/model";
import { MAX_FORM_BYTES, readBody } from "../body-limit";
import {
  buildSetCookie,
  COOKIE_MAX_AGE_SECONDS,
  mintAuthCookie,
  shouldUseSecureCookie,
} from "./cookie";
import {
  formTooLargeResponse,
  noStoreHeaders,
  passwordPageResponse,
  attemptUnavailableResponse,
  rateLimitedResponse,
  signingSecretMissingResponse,
} from "./page";
import { attemptPassword } from "./attempt";
import { clientIp } from "./ratelimit";
import {
  accessModeOf,
  authActionPath,
  safeNextPath,
  type AccessDeps,
} from "./resolve";

/**
 * Handle one form submission.
 *
 * Returns `null` when the asset is not protected at all — there is no password
 * endpoint on a public asset, and the caller turns that into the ordinary
 * `404` rather than confirming that the ID exists and is unprotected.
 */
export async function handleAuthSubmit(
  asset: AssetMetadata,
  request: Request,
  deps: AccessDeps,
): Promise<Response | null> {
  if (accessModeOf(asset) !== "password") return null;

  const secret = deps.signingSecret;
  if (!secret) return signingSecretMissingResponse();

  const protection = await deps.metadata.findProtection(asset.id);
  if (!protection) return signingSecretMissingResponse();

  const form = await readForm(request);
  if (!form) return formTooLargeResponse();
  const action = authActionPath(deps.urlId, deps.siteHost);
  const fallback = deps.siteHost ? "/" : `/files/${deps.urlId}/`;
  const next = safeNextPath(form.next, fallback);

  const now = deps.now ?? Date.now();
  const result = await attemptPassword({ limits: deps.limits, signingSecret: secret }, asset.id, protection, form.password, clientIp(request), now);
  if (result.kind === "limited") return rateLimitedResponse(result.retryAfterSeconds, true);
  if (result.kind === "unavailable") return attemptUnavailableResponse(true);
  if (result.kind === "wrong") {
    return passwordPageResponse({ action, next, error: "Wrong password. Try again." });
  }

  const value = await mintAuthCookie(secret, {
    assetId: asset.id,
    passwordVersion: protection.version,
    exp: Math.floor(now / 1000) + COOKIE_MAX_AGE_SECONDS,
  });

  return new Response(null, {
    status: 303,
    headers: {
      Location: next,
      "Set-Cookie": buildSetCookie({
        value,
        siteHost: deps.siteHost,
        urlId: deps.urlId,
        secure: shouldUseSecureCookie(new URL(request.url)),
      }),
      ...noStoreHeaders(),
    },
  });
}

/**
 * Read `password` and `next` out of the submitted form.
 *
 * A body that is not a form at all (a probe, a crawler) yields neither field
 * and lands on the wrong-password path, which is the right answer: it is an
 * attempt, and it should be counted as one. Null when the form is too large to
 * read: no password in it is tried.
 */
async function readForm(request: Request): Promise<{ password?: string; next?: string } | null> {
  try {
    const body = await readBody(request, MAX_FORM_BYTES);
    if (!body) return null;
    const data = await new Response(body, { headers: { "Content-Type": request.headers.get("Content-Type") ?? "" } }).formData();
    const password = data.get("password");
    const next = data.get("next");
    return {
      password: typeof password === "string" ? password : undefined,
      next: typeof next === "string" ? next : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * What a browser makes of a path Serve is about to send it to (ADR-013 C3).
 *
 * A URL parser drops tabs and newlines, reads a backslash as a slash and
 * resolves dot segments, `%2e` included, so the text of a path does not say
 * where it leads. Both functions parse the value first and judge the result.
 */

import { parseAssetPath, type AssetPath } from "../access/token";

const ORIGIN = "http://site.invalid";
/** Stands for the site's root, so a path that climbs out of it shows. */
const SITE_ROOT = "/site";

/** `value` as a path on the origin that sent it, or null when it leads anywhere else. */
export function originPath(value: string): string | null {
  if (!value.startsWith("/") || !URL.canParse(value, ORIGIN)) return null;
  const url = new URL(value, ORIGIN);
  if (url.origin !== ORIGIN || url.pathname.startsWith("//")) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

export interface ResolvedTarget {
  /** Percent-encoded path and query, ready to follow the site's root. */
  location: string;
  /** The file it names, as a request for `location` would read it. */
  path: AssetPath;
}

/**
 * Where a rooted URL path leads inside a site, or null when it leaves the site
 * or names something no request can ask for.
 */
export function siteTarget(to: string): ResolvedTarget | null {
  const { pathname, search } = new URL(`${ORIGIN}${SITE_ROOT}${to}`);
  if (!pathname.startsWith(`${SITE_ROOT}/`)) return null;
  const rooted = pathname.slice(SITE_ROOT.length);
  const path = parseAssetPath(rooted);
  return path === null ? null : { location: `${rooted}${search}`, path };
}

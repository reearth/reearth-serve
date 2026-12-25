/**
 * `_headers` and `_redirects` in the delivery path (ADR-013 C3).
 *
 * The Node e2e runtime has no extraction container, so no archive there ever
 * contains a control file — the same reason C1 is covered here. These tests run
 * against the real app and the real file handler, with the parsed rules seeded
 * onto the version exactly as the extraction-completion hook would leave them.
 */
import { describe, expect, test } from "vitest";
import {
  APP_JS, ASSET_ID, INDEX_HTML, protect, seedEntry, seedHosting, seedNotFoundPage,
  VERSION_ID,
} from "../../adapters/memory/fixture";
import { siteFixture, SUFFIX } from "../../adapters/memory/site-fixture";
import { parseHeaders, parseRedirects, type SiteHosting } from "../site/rules";
import { ENTRY_CACHE_CONTROL } from "./caching";

const ABOUT_HTML = "<!doctype html><title>about</title>";

function hosting(opts: { headers?: string; redirects?: string }): SiteHosting {
  const h = parseHeaders(opts.headers ?? "");
  const r = parseRedirects(opts.redirects ?? "");
  return { headers: h.rules, redirects: r.rules, warnings: [...h.warnings, ...r.warnings] };
}

/** The seeded archive plus an `about.html`, with the given rules in force. */
async function rulesFixture(opts: { headers?: string; redirects?: string }) {
  const f = await siteFixture();
  await seedEntry(f.storage, "about.html", ABOUT_HTML);
  seedHosting(f.versions, hosting(opts));
  return f;
}

describe("_redirects", () => {
  test("a forced rule runs before the lookup and shadows a real file", async () => {
    const { app } = await rulesFixture({ redirects: "/about.html /about 301!" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/about.html`);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/about`);
    expect(await res.text()).toBe("");
  });

  test("a plain rule is shadowed by the file that exists", async () => {
    const { app } = await rulesFixture({ redirects: "/about.html /elsewhere 301" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/about.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ABOUT_HTML);
  });

  test("a plain rule fires once the lookup misses", async () => {
    const { app } = await rulesFixture({ redirects: "/old/* /about.html 302" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/old/page`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/about.html`);
  });

  test("the query string survives and the cache policy follows the status", async () => {
    const { app } = await rulesFixture({
      redirects: ["/moved /about.html 301", "/temp /about.html 302"].join("\n"),
    });
    const permanent = await app.request(`http://localhost/files/${ASSET_ID}/moved?a=1&b=2`);
    expect(permanent.headers.get("Location")).toBe(`/files/${ASSET_ID}/about.html?a=1&b=2`);
    expect(permanent.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);

    const temporary = await app.request(`http://localhost/files/${ASSET_ID}/temp`);
    expect(temporary.headers.get("Cache-Control")).toBe("no-store");
  });

  test("a 200 rule rewrites: the other file's bytes at the request URL", async () => {
    const { app } = await rulesFixture({ redirects: "/* /index.html 200" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/deep/route`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
    expect(res.headers.get("Location")).toBeNull();
    // Served by the normal path, so it keeps the ETag and the HTML policy.
    expect(res.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);
  });

  test("a rewrite that finds nothing still 404s rather than looping", async () => {
    const { app } = await rulesFixture({ redirects: "/* /nowhere.html 200" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/deep/route`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "File not found" });
  });

  test(":splat is substituted into the target", async () => {
    const { app } = await rulesFixture({ redirects: "/old/* /:splat 301" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/old/about.html`);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/about.html`);
  });

  test("rules are consulted before the directory probe, and only a miss reaches it", async () => {
    // A `/*` rewrite is more specific than "this might be a directory", so it
    // wins — the author asked for every miss to render the shell.
    const shadowed = await rulesFixture({ redirects: "/* /index.html 200" });
    const rewritten = await shadowed.app.request(`http://localhost/files/${ASSET_ID}/docs`);
    expect(rewritten.status).toBe(200);
    expect(await rewritten.text()).toBe(INDEX_HTML);

    // With no rule for that path, A1's directory redirect is unchanged.
    const plain = await rulesFixture({ redirects: "/nothing /elsewhere 301" });
    const res = await plain.app.request(`http://localhost/files/${ASSET_ID}/docs`);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/docs/`);
  });

  test("the site host gets a Location without the /files/{id} prefix", async () => {
    const { app } = await rulesFixture({ redirects: "/moved /about.html 301" });
    const host = `${ASSET_ID}${SUFFIX}`;
    const res = await app.request(`http://${host}/moved?q=1`, { headers: { Host: host } });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("/about.html?q=1");
  });
});

describe("_headers", () => {
  const headers = [
    "/*",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    "/about.html",
    "  Content-Security-Policy: default-src 'self'",
  ].join("\n");

  test("rules land on a 200", async () => {
    const { app } = await rulesFixture({ headers });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/about.html`);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    // The apex applies neither: a site host takes both.
    expect(res.headers.get("Referrer-Policy")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  });

  test("and on a 304", async () => {
    const { app } = await rulesFixture({ headers });
    const first = await app.request(`http://localhost/files/${ASSET_ID}/about.html`);
    const etag = first.headers.get("ETag")!;
    const res = await app.request(`http://localhost/files/${ASSET_ID}/about.html`, {
      headers: { "If-None-Match": etag },
    });
    expect(res.status).toBe(304);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  test("and on a 206", async () => {
    const { app } = await rulesFixture({ headers });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/about.html`, {
      headers: { Range: "bytes=0-9" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  test("and on the SPA fallback, matched against the requested route", async () => {
    const f = await siteFixture();
    await f.metadata.update(ASSET_ID, { spa: true });
    seedHosting(f.versions, hosting({ headers: "/app/*\n  X-Frame-Options: DENY" }));
    const res = await f.app.request(`http://localhost/files/${ASSET_ID}/app/deep`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  test("and on the archive's own 404.html", async () => {
    const f = await siteFixture();
    await seedNotFoundPage(f.storage);
    seedHosting(f.versions, hosting({ headers }));
    const res = await f.app.request(`http://localhost/files/${ASSET_ID}/missing`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    // The error page's own policy is untouched by the rule.
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("but not on the JSON 404", async () => {
    const { app } = await rulesFixture({ headers });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/missing`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Frame-Options")).toBeNull();
  });

  test("a denylisted header never reaches the response", async () => {
    // Seeded through the parser, which drops both names, so the stored rules
    // cannot carry them.
    const parsed = hosting({ headers: "/*\n  Cache-Control: public, max-age=99999999\n  ETag: \"mine\"" });
    expect(parsed.warnings).toHaveLength(2);
    const f = await siteFixture();
    seedHosting(f.versions, parsed);
    const res = await f.app.request(`http://localhost/files/${ASSET_ID}/`);
    expect(res.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);
  });

  test("the handler wins: Vary, CORS and the preview noindex", async () => {
    const f = await siteFixture();
    seedHosting(f.versions, hosting({
      headers: [
        "/*",
        "  X-Robots-Tag: all",
        "  Vary: Nothing",
        "  Access-Control-Allow-Origin: https://evil.test",
      ].join("\n"),
    }));
    // A version-ID host is a pinned preview, so the handler sets noindex after
    // the rules have been applied.
    const host = `${VERSION_ID}${SUFFIX}`;
    const res = await f.app.request(`http://${host}/assets/app.js`, {
      headers: { Host: host, "Accept-Encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});

describe("the control files themselves", () => {
  test("are never served", async () => {
    const { app, storage } = await rulesFixture({});
    await seedEntry(storage, "_headers", "/*\n  X-A: 1", "text/plain");
    await seedEntry(storage, "_redirects", "/a /b 301", "text/plain");
    for (const name of ["_headers", "_redirects"]) {
      const res = await app.request(`http://localhost/files/${ASSET_ID}/${name}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "File not found" });
    }
  });

  test("are not served through a rewrite", async () => {
    for (const redirects of ["/c /_headers 200", "/c /%5Fredirects 200!"]) {
      const { app, storage } = await rulesFixture({ redirects });
      await seedEntry(storage, "_headers", "/*", "text/plain");
      await seedEntry(storage, "_redirects", "/a /b", "text/plain");
      expect((await app.request(`/files/${ASSET_ID}/c`)).status).toBe(404);
    }
  });

  test("are not served on a site host either", async () => {
    const { app, storage } = await rulesFixture({});
    await seedEntry(storage, "_headers", "/*\n  X-A: 1", "text/plain");
    const host = `${ASSET_ID}${SUFFIX}`;
    const res = await app.request(`http://${host}/_headers`, { headers: { Host: host } });
    expect(res.status).toBe(404);
  });
});

describe("interaction with the rest of delivery", () => {
  test("a protected site answers 401 before any rule is consulted", async () => {
    const f = await rulesFixture({ redirects: "/secret /about.html 301!" });
    await protect(f.metadata, ASSET_ID, "hunter22");
    const res = await f.app.request(`http://localhost/files/${ASSET_ID}/secret`);
    expect(res.status).toBe(401);
    expect(res.headers.get("Location")).toBeNull();
  });

  test("a version with no rules behaves exactly as before", async () => {
    const f = await siteFixture();
    await seedEntry(f.storage, "about.html", ABOUT_HTML);
    const res = await f.app.request(`http://localhost/files/${ASSET_ID}/about.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ABOUT_HTML);
    expect(res.headers.get("X-Frame-Options")).toBeNull();
    const missing = await f.app.request(`http://localhost/files/${ASSET_ID}/_headers`);
    expect(missing.status).toBe(404);
  });

  test("a preview host uses the rules of the version it resolves to", async () => {
    const f = await rulesFixture({ headers: "/*\n  X-Frame-Options: DENY" });
    const host = `${VERSION_ID}${SUFFIX}`;
    const res = await f.app.request(`http://${host}/about.html`, { headers: { Host: host } });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  test("a single-file asset is untouched by rules on its asset row", async () => {
    const f = await siteFixture();
    // Forced onto the asset past the hook's archive-only rule, to prove the
    // handler does not depend on that rule.
    const single = f.metadata.assets.get("fedcba9876543210")!;
    f.metadata.assets.set(single.id, { ...single, hosting: hosting({ redirects: "/* /x 301!" }) });
    const res = await f.app.request(`http://localhost/files/${single.id}/anything`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("FeatureCollection");
  });
});

describe("gzip-stored entries keep working under rules", () => {
  test("passthrough is unaffected", async () => {
    const { app } = await rulesFixture({ headers: "/*\n  X-Frame-Options: DENY" });
    const res = await app.request(`http://localhost/files/${ASSET_ID}/assets/app.js`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(APP_JS);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });
});

describe("_headers cannot undo the delivery's own safety headers (ADR-013 C3)", () => {
  const stored = (headers: Record<string, string>): SiteHosting =>
    ({ headers: [{ pattern: "/*", headers }], redirects: [], warnings: [] });

  test("on the apex, a stored rule cannot inline HTML, enable sniffing or lift the sandbox", async () => {
    const f = await siteFixture();
    await seedEntry(f.storage, "notes.txt", "hi", "text/plain");
    // Rules parsed before the denylist grew are still on the version.
    seedHosting(f.versions, stored({
      "content-disposition": "inline",
      "x-content-type-options": "sniff",
      "content-security-policy": "default-src *",
      "x-frame-options": "DENY",
    }));
    const html = await f.app.request(`/files/${ASSET_ID}/index.html`);
    expect(html.headers.get("Content-Disposition")).toBe('attachment; filename="index.html"');
    expect(html.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(html.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(html.headers.get("X-Frame-Options")).toBe("DENY");

    const text = await f.app.request(`/files/${ASSET_ID}/notes.txt`);
    expect(text.headers.get("Content-Disposition")).toBe('inline; filename="notes.txt"');
    expect(text.headers.get("Content-Security-Policy")).toBeNull();
  });

  test("a stored rule cannot set a header whose effect outlives the response, on either kind of host", async () => {
    const f = await siteFixture();
    const names = [
      "Strict-Transport-Security", "NEL", "Report-To", "Reporting-Endpoints", "Refresh", "Clear-Site-Data", "Alt-Svc",
      "Accept-CH", "Critical-CH", "Set-Login", "Use-As-Dictionary", "Service-Worker-Allowed",
      "Public-Key-Pins", "Public-Key-Pins-Report-Only",
    ];
    seedHosting(f.versions, stored(Object.fromEntries(names.map((name) => [name.toLowerCase(), "x"]))));
    const host = `${ASSET_ID}${SUFFIX}`;
    const site = await f.app.request(`http://${host}/`, { headers: { Host: host } });
    const apex = await f.app.request(`/files/${ASSET_ID}/index.html`);
    for (const res of [site, apex]) for (const name of names) expect(res.headers.get(name), name).toBeNull();
  });

  test("a rule cannot tell a cache or a proxy to keep a response Serve marked otherwise", async () => {
    const f = await siteFixture();
    const names = [
      "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control", "Expires", "Pragma",
      "X-Accel-Expires", "X-Accel-Redirect", "X-Sendfile", "Location",
      "Age", "Edge-Control", "TE", "Proxy-Connection", "Proxy-Authenticate", "Set-Cookie2", "Date",
      "Cache-Tag", "Edge-Cache-Tag", "Netlify-Vary", "Surrogate-Key", "No-Vary-Search", "X-LIGHTTPD-send-file", "X-LiteSpeed-Tag",
      "X-Reproxy-URL", "X-Envoy-Upstream-Service-Time",
    ];
    seedHosting(f.versions, stored(Object.fromEntries(names.map((name) => [name.toLowerCase(), "x"]))));
    const host = `${ASSET_ID}${SUFFIX}`;
    const site = await f.app.request(`http://${host}/`, { headers: { Host: host } });
    const apex = await f.app.request(`/files/${ASSET_ID}/index.html`);
    for (const res of [site, apex]) for (const name of names) expect(res.headers.get(name), name).toBeNull();
  });

  test("a header that speaks for a whole origin applies on a site host and not on the shared apex", async () => {
    const f = await siteFixture();
    const names = ["Origin-Agent-Cluster", "Content-Security-Policy-Report-Only", "Link", "Speculation-Rules"];
    seedHosting(f.versions, stored(Object.fromEntries(names.map((name) => [name.toLowerCase(), "x"]))));
    const host = `${ASSET_ID}${SUFFIX}`;
    const site = await f.app.request(`http://${host}/`, { headers: { Host: host } });
    const apex = await f.app.request(`/files/${ASSET_ID}/index.html`);
    for (const name of names) {
      expect(site.headers.get(name), name).toBe("x");
      expect(apex.headers.get(name), name).toBeNull();
    }
  });

  test("on a site host, the site's own CSP still applies, and disposition stays inline", async () => {
    const f = await siteFixture();
    seedHosting(f.versions, stored({
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'self'",
    }));
    const host = `${ASSET_ID}${SUFFIX}`;
    const res = await f.app.request(`http://${host}/`, { headers: { Host: host } });
    expect(res.headers.get("Content-Disposition")).toBe('inline; filename="index.html"');
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'self'");
  });
});

/** Every name a rule must not reach a response with on a site host. */
const DENIED_ON_A_SITE = [
  "accept-ch", "critical-ch", "set-login", "use-as-dictionary", "date", "edge-control", "vendor-cache-control",
  "cache-tag", "vendor-cache-tag", "surrogate-key", "netlify-vary", "no-vary-search", "x-lighttpd-send-file",
  "x-envoy-upstream", "x-litespeed-cache", "x-reproxy-url",
  "refresh", "clear-site-data", "nel", "report-to", "reporting-endpoints",
  "strict-transport-security", "public-key-pins", "public-key-pins-report-only",
  "service-worker-allowed", "alt-svc", "location", "content-location", "set-cookie2",
  "connection", "keep-alive", "proxy-authenticate", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade", "expires", "pragma", "age", "cdn-cache-control",
  "cloudflare-cdn-cache-control", "surrogate-control", "x-accel-redirect", "x-sendfile",
];

describe("which rule headers reach a response (ADR-013 C3)", () => {
  const SITE = `${ASSET_ID}${SUFFIX}`;
  const names = (res: Response) => [...res.headers.keys()].sort();

  /** Rules straight onto the version, as one extracted earlier would hold them. */
  async function stored(headers: Record<string, string>) {
    const f = await siteFixture();
    await seedEntry(f.storage, "notes.txt", "hi", "text/plain");
    const plain = {
      apex: names(await f.app.request(`/files/${ASSET_ID}/notes.txt`)),
      site: names(await f.app.request(`http://${SITE}/notes.txt`, { headers: { Host: SITE } })),
    };
    seedHosting(f.versions, { headers: [{ pattern: "/*", headers }], redirects: [], warnings: [] });
    const apex = await f.app.request(`/files/${ASSET_ID}/notes.txt`);
    const site = await f.app.request(`http://${SITE}/notes.txt`, { headers: { Host: SITE } });
    expect([apex.status, site.status]).toEqual([200, 200]);
    return { ...f, plain, apex, site };
  }

  test("the apex applies the allowlist and nothing else", async () => {
    const allowed = {
      "x-robots-tag": "noindex",
      "x-frame-options": "DENY",
      "permissions-policy": "camera=()",
      "content-language": "ja",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cross-origin-resource-policy": "cross-origin",
    };
    const { apex, plain } = await stored({
      ...allowed,
      ...Object.fromEntries(DENIED_ON_A_SITE.map((name) => [name, "x"])),
      link: "</app.css>; rel=preload; as=style",
      "referrer-policy": "unsafe-url",
      "content-security-policy": "default-src *",
      "x-anything-else": "1",
    });
    expect(names(apex)).toEqual([...plain.apex, ...Object.keys(allowed)].sort());
    for (const [name, value] of Object.entries(allowed)) expect(apex.headers.get(name)).toBe(value);
  });

  test("the apex applies the same allowlist to the archive's 404.html", async () => {
    const f = await siteFixture();
    await seedNotFoundPage(f.storage);
    const headers = { "x-frame-options": "DENY", link: "</app.css>; rel=preload", "referrer-policy": "unsafe-url", "x-anything-else": "1" };
    seedHosting(f.versions, { headers: [{ pattern: "/*", headers }], redirects: [], warnings: [] });
    const apex = await f.app.request(`/files/${ASSET_ID}/missing`);
    const site = await f.app.request(`http://${SITE}/missing`, { headers: { Host: SITE } });
    expect([apex.status, site.status]).toEqual([404, 404]);
    expect(Object.keys(headers).map((name) => apex.headers.has(name))).toEqual([true, false, false, false]);
    expect(Object.keys(headers).map((name) => site.headers.has(name))).toEqual([true, true, true, true]);
  });

  test("a site host drops the denied names of a stored rule and keeps the rest", async () => {
    const kept = {
      link: "</app.css>; rel=preload; as=style",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'",
      "x-anything-else": "1",
    };
    const { site, plain } = await stored({
      ...kept, ...Object.fromEntries(DENIED_ON_A_SITE.map((name) => [name, "x"])),
    });
    expect(names(site)).toEqual([...plain.site, ...Object.keys(kept)].sort());
  });

  test("a stored value that no header can carry is left out", async () => {
    const { apex, site, plain } = await stored({ "content-language": "日本語" });
    expect(names(apex)).toEqual(plain.apex);
    expect(names(site)).toEqual(plain.site);
  });

  test("the case and spacing of a stored name do not matter", async () => {
    const { apex, site, plain } = await stored({
      "Refresh": "1", " Clear-Site-Data ": "\"*\"", "NEL\t": "{}", " X-Frame-Options ": "DENY",
    });
    expect(names(apex)).toEqual([...plain.apex, "x-frame-options"].sort());
    expect(names(site)).toEqual([...plain.site, "x-frame-options"].sort());
  });

  test("a cookie read keeps its own Cross-Origin-Resource-Policy", async () => {
    const f = await stored({ "cross-origin-resource-policy": "cross-origin" });
    await protect(f.metadata, ASSET_ID, "hunter22");
    const posted = await f.app.request(`/files/${ASSET_ID}/_serve/auth`, {
      method: "POST", body: new URLSearchParams({ password: "hunter22" }),
    });
    const cookie = posted.headers.get("Set-Cookie")!.split(";")[0];
    const res = await f.app.request(`/files/${ASSET_ID}/notes.txt`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  });
});

describe("a redirect stays inside the site (ADR-013 C3)", () => {
  const ORIGINS = {
    apex: { root: `http://localhost/files/${ASSET_ID}/`, headers: {} },
    site: { root: `http://${ASSET_ID}${SUFFIX}/`, headers: { Host: `${ASSET_ID}${SUFFIX}` } },
  };
  const PATHS = [
    "%09/other.example", "%0A/other.example", "%0D%0A/other.example", "/other.example",
    "//other.example", "%09//other.example", "%252e%252e/%252e%252e/x", "%252e%252e//other.example",
    "a//other.example", "%3F/other.example", "%23/other.example", "https:/other.example",
    "https://other.example", "@other.example", "%E6%97%A5%E6%9C%AC", "%20/other.example",
  ];

  /** Follow one rule on one origin the way a browser resolves `Location`. */
  async function follow(redirects: SiteHosting["redirects"], origin: keyof typeof ORIGINS, path: string) {
    const f = await siteFixture();
    seedHosting(f.versions, { headers: [], redirects, warnings: [] });
    const { root, headers } = ORIGINS[origin];
    const res = await f.app.request(`${root}${path}`, { headers });
    const location = res.headers.get("Location");
    return { status: res.status, root, target: location === null ? null : new URL(location, `${root}${path}`).href };
  }

  describe.each(["apex", "site"] as const)("on the %s", (origin) => {
    test.each(PATHS)("a splat rule given %s", async (path) => {
      for (const force of [true, false]) {
        for (const to of ["/:splat", "/sub/../:splat", "/:splat/"]) {
          const { status, target, root } = await follow([{ from: "/s/*", to, status: 302, force }], origin, `s/${path}`);
          if (target === null) expect([400, 404]).toContain(status);
          else expect(target.startsWith(root) && !target.slice(root.length).startsWith("/"), `${to} gave ${target}`).toBe(true);
        }
      }
    });

    test.each([
      "/.//other.example", "/x/..//other.example", "/%2e//other.example", "/x/%2E%2e//other.example",
      "/../../other", "/%2e%2e/%2E%2E/other", "/\t/other.example", "/\\other.example",
      "//other.example", "https://other.example/", "/%2Fother.example", "/%5Cother.example",
    ])("a stored target %s does not match", async (to) => {
      for (const status of [200, 302]) {
        const res = await follow([{ from: "/go", to, status, force: true }], origin, "go");
        expect([res.status, res.target], String(status)).toEqual([404, null]);
      }
    });

    test("an ordinary splat keeps every character of the path it moves", async () => {
      const name = "a%20b/100%25%3F%23%E6%97%A5.txt";
      const { target, root } = await follow(parseRedirects("/old/* /new/:splat 301").rules, origin, `old/${name}?q=1`);
      expect(target).toBe(`${root}new/${name}?q=1`);
    });

    test("a rewrite serves the file its target names, encoded or not", async () => {
      const f = await siteFixture();
      await seedEntry(f.storage, "a b.txt", "spaced", "text/plain");
      await seedEntry(f.storage, "50%25.txt", "percent", "text/plain");
      seedHosting(f.versions, hosting({ redirects: "/one /a%20b.txt 200\n/r/* /:splat 200" }));
      const { root, headers } = ORIGINS[origin];
      expect(await (await f.app.request(`${root}one`, { headers })).text()).toBe("spaced");
      expect(await (await f.app.request(`${root}r/50%2525.txt`, { headers })).text()).toBe("percent");
    });
  });

  test("a directory redirect on a site host stays on it", async () => {
    const f = await siteFixture();
    const { root, headers } = ORIGINS.site;
    await seedEntry(f.storage, "\t/x/index.html", INDEX_HTML);
    const inside = await f.app.request(`${root}%09/x`, { headers });
    expect(new URL(inside.headers.get("Location")!, root).href).toBe(`${root}%09/x/`);
    for (const path of ["/docs", "%2Fdocs", ".//docs"]) {
      const res = await f.app.request(`${root}${path}`, { headers });
      expect([res.status, res.headers.get("Location")]).toEqual([400, null]);
    }
  });
});

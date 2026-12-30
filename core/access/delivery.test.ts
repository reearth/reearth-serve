import { expectProblem, withDetail } from "../errors.testing";
/**
 * Password-protected sites end to end through the real app (ADR-013 B7):
 * the check in the file handler, the challenge, the form endpoint, the cookie,
 * the rate limiter, the caching and CORS changes, and the PATCH that turns it
 * on.
 *
 * Everything runs against the in-memory adapters from `core/testing/`, so the
 * routing, the zod validation, the authorization and the stores all take part.
 */
import { describe, expect, test, vi } from "vitest";
import {
  ASSET_ID, fixture, INDEX_HTML, protect, seedEntry, SINGLE_FILE_ID, TEST_ITERATIONS, VERSION_ID,
} from "../../adapters/memory/fixture";
import { PROJECT_ID, SITE_URLS, siteFixture, SUFFIX } from "../../adapters/memory/site-fixture";
import { setAssetAccess } from "../asset/usecase";
import { APEX_COOKIE, SITE_COOKIE } from "./cookie";
import { RATE_LIMIT_PER_IP } from "./ratelimit";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { SqlRequestLimits } from "../../adapters/sql/request-limits";
import type { LimitGrant, LimitRule } from "../limits/port";

const PASSWORD = "correct-horse-battery";
const BROWSER = { Accept: "text/html,application/xhtml+xml" };
/** The origin of the fixture's `BASE_URL`. */
const OWN_ORIGIN = "https://example.test";
const LISTED_ORIGIN = "https://viewer.example.net";

function basic(password: string): Record<string, string> {
  return { Authorization: `Basic ${btoa(`viewer:${password}`)}` };
}

/** A protected archive asset, reachable both by path and on its site host. */
async function protectedFixture() {
  const f = await siteFixture();
  await protect(f.metadata, ASSET_ID, PASSWORD);
  return f;
}

/** Any app the fixtures hand back; `request` is all these helpers need. */
type TestApp = { request: (url: string, init?: RequestInit) => Response | Promise<Response> };

/** Submit the password form. */
function submit(
  app: TestApp,
  path: string,
  body: Record<string, string>,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body).toString(),
  });
}

/** The `name=value` pair out of a `Set-Cookie` header. */
function cookieFrom(res: Response): string {
  const header = res.headers.get("Set-Cookie") ?? "";
  const pair = header.split(";")[0];
  if (!pair.includes("=")) throw new Error(`no cookie in "${header}"`);
  return pair;
}

describe("a public asset pays nothing", () => {
  test("no password material is ever read for it", async () => {
    const { app, metadata } = await fixture();
    const res = await app.request(`/files/${ASSET_ID}`);
    expect(res.status).toBe(200);
    // The whole point of `resolveAccess`: the common path takes no extra I/O.
    expect(metadata.protectionCalls).toBe(0);
    expect(res.headers.get("Cache-Control")).not.toContain("private");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Vary") ?? "").not.toContain("Cookie");
  });

  test("it still serves without SIGNING_SECRET configured", async () => {
    const { app } = await fixture({ signingSecret: undefined });
    expect((await app.request(`/files/${ASSET_ID}`)).status).toBe(200);
  });
});

describe("the challenge", () => {
  test("a browser navigation gets the form, and no native dialog", async () => {
    const { app } = await protectedFixture();
    const res = await app.request(`/files/${ASSET_ID}`, { headers: BROWSER });
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    // Omitted on purpose: with it the browser stacks its own credential prompt
    // on top of the page.
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
    const html = await res.text();
    expect(html).toContain(`action="/files/${ASSET_ID}/_serve/auth"`);
    expect(html).toContain('type="password"');
    expect(html).toContain(`value="/files/${ASSET_ID}"`);
    // The bytes are not in it.
    expect(html).not.toContain(INDEX_HTML);
  });

  test("everything else gets JSON and WWW-Authenticate", async () => {
    const { app } = await protectedFixture();
    const res = await app.request(`/files/${ASSET_ID}`);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Basic realm="reearth-serve", charset="UTF-8"');
    expect(await res.json()).toEqual({ error: "authentication required" });
  });

  test("401, not 404: protection hides the bytes, not the existence", async () => {
    const { app } = await protectedFixture();
    expect((await app.request(`/files/${ASSET_ID}/nope.js`)).status).toBe(401);
  });

  test("no password material leaks into the challenge", async () => {
    const { app } = await protectedFixture();
    const html = await (await app.request(`/files/${ASSET_ID}`, { headers: BROWSER })).text();
    expect(html).not.toContain("pbkdf2");
  });
});

describe("Authorization: Basic", () => {
  test("the right password serves the file, private and never credentialed", async () => {
    const { app } = await protectedFixture();
    const res = await app.request(`/files/${ASSET_ID}`, {
      headers: { ...basic(PASSWORD), Origin: OWN_ORIGIN },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
    // A2's policy, plus `private` (ADR-013 B7).
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
    // Basic is sent on purpose, so it needs no credentialed CORS.
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    const vary = res.headers.get("Vary") ?? "";
    expect(vary).toContain("Cookie");
    expect(vary).toContain("Authorization");
    expect(vary).toContain("Origin");
  });

  test("a non-HTML file revalidates every time, privately", async () => {
    const { app } = await protectedFixture();
    const res = await app.request(`/files/${ASSET_ID}/assets/app.js`, {
      headers: { ...basic(PASSWORD), "Accept-Encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
    // The gzip `Vary` survives the merge rather than being overwritten.
    const vary = res.headers.get("Vary") ?? "";
    expect(vary).toContain("Accept-Encoding");
    expect(vary).toContain("Cookie");
  });

  test("the wrong password is another 401", async () => {
    const { app } = await protectedFixture();
    const res = await app.request(`/files/${ASSET_ID}`, { headers: basic("wrong-password") });
    expect(res.status).toBe(401);
  });

  test(`${RATE_LIMIT_PER_IP} wrong passwords from one IP, then 429`, async () => {
    // A password this isolate has never verified, so no memo entry lets it
    // past the limiter.
    const fresh = "limiter-basic-password";
    const { app, metadata } = await siteFixture();
    await protect(metadata, ASSET_ID, fresh);
    const headers = { ...basic("wrong-password"), "CF-Connecting-IP": "203.0.113.7" };
    for (let i = 0; i < RATE_LIMIT_PER_IP; i++) {
      expect((await app.request(`/files/${ASSET_ID}`, { headers })).status).toBe(401);
    }
    const res = await app.request(`/files/${ASSET_ID}`, { headers });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    // Even the correct password waits out the window: the limiter is what
    // makes a low-entropy shared secret safe.
    const right = await app.request(`/files/${ASSET_ID}`, {
      headers: { ...basic(fresh), "CF-Connecting-IP": "203.0.113.7" },
    });
    expect(right.status).toBe(429);
    // Another visitor is unaffected.
    const other = await app.request(`/files/${ASSET_ID}`, {
      headers: { ...basic(fresh), "CF-Connecting-IP": "198.51.100.4" },
    });
    expect(other.status).toBe(200);
  });
});

describe("the password memo (ADR-013 B7)", () => {
  class CountingLimits extends SqlRequestLimits {
    calls = 0;
    constructor() { super(createSqliteClient()); }
    override async take(rule: LimitRule, now: number) { this.calls++; return super.take(rule, now); }
    override async refund(grant: LimitGrant) { this.calls++; return super.refund(grant); }
  }
  const from = { "CF-Connecting-IP": "203.0.113.30" };
  /** One for the client and one for the asset, each counted and given back. */
  const CALLS_OF_ONE_CHECK = 4;

  test("only a check writes: not a verified password, for Basic and the form alike, and not a cookie", async () => {
    const memoPassword = "memo-only-password";
    const requestLimits = new CountingLimits();
    const { app, metadata } = await siteFixture({ deps: { requestLimits } });
    await protect(metadata, ASSET_ID, memoPassword);

    const posted = await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: memoPassword, next: "/" }, from);
    expect(posted.status).toBe(303);
    expect(requestLimits.calls).toBe(CALLS_OF_ONE_CHECK);

    requestLimits.calls = 0;
    for (let i = 0; i < 3; i++) {
      const res = await app.request(`/files/${ASSET_ID}`, { headers: { ...basic(memoPassword), ...from } });
      expect(res.status).toBe(200);
    }
    const cookie = await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookieFrom(posted) } });
    expect(cookie.status).toBe(200);
    expect(requestLimits.calls).toBe(0);
  });

  test("a password change misses the memo", async () => {
    const requestLimits = new CountingLimits();
    const { app, metadata } = await siteFixture({ deps: { requestLimits } });
    await protect(metadata, ASSET_ID, "memo-version-password");
    expect((await app.request(`/files/${ASSET_ID}`, { headers: { ...basic("memo-version-password"), ...from } })).status).toBe(200);
    // Same password, new password_version: verified again from scratch.
    await protect(metadata, ASSET_ID, "memo-version-password");
    requestLimits.calls = 0;
    expect((await app.request(`/files/${ASSET_ID}`, { headers: { ...basic("memo-version-password"), ...from } })).status).toBe(200);
    expect(requestLimits.calls).toBe(CALLS_OF_ONE_CHECK);
  });
});

describe("the password form", () => {
  test("the right password sets the cookie and 303s to `next`", async () => {
    const { app } = await protectedFixture();
    const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, {
      password: PASSWORD,
      next: `/files/${ASSET_ID}/docs/`,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/docs/`);
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie.startsWith(`${APEX_COOKIE}=`)).toBe(true);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    // On the apex the cookie is scoped to the asset's own file prefix.
    expect(setCookie).toContain(`Path=/files/${ASSET_ID}`);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("the cookie then serves the files", async () => {
    const { app } = await protectedFixture();
    const cookie = cookieFrom(
      await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: PASSWORD, next: "/" }),
    );
    const res = await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
  });

  test("changing the password rejects the old cookie", async () => {
    const { app, metadata } = await protectedFixture();
    const cookie = cookieFrom(
      await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: PASSWORD, next: "/" }),
    );
    expect((await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookie } })).status).toBe(200);

    await protect(metadata, ASSET_ID, "a-brand-new-password");
    expect((await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  test("the wrong password re-renders the form with an error, 401", async () => {
    const { app } = await protectedFixture();
    const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, {
      password: "nope",
      next: "/",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Wrong password");
    expect(html).toContain('type="password"');
  });

  test("an off-origin `next` is refused", async () => {
    const { app } = await protectedFixture();
    for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example"]) {
      const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: PASSWORD, next });
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/`);
    }
  });

  test("on a site host only the site's own prefix comes off `next`", async () => {
    const { app } = await protectedFixture();
    const host = `${ASSET_ID}${SUFFIX}`;
    for (const [next, location] of [[`/files/${ASSET_ID}/docs/`, "/docs/"], [`/files/${ASSET_ID}0/x`, `/files/${ASSET_ID}0/x`]]) {
      const res = await submit(app, `http://${host}/_serve/auth`, { password: PASSWORD, next }, { Host: host });
      expect([res.status, res.headers.get("Location")]).toEqual([303, location]);
    }
  });

  test("failed submits are rate limited too", async () => {
    const fresh = "limiter-form-password";
    const { app, metadata } = await siteFixture();
    await protect(metadata, ASSET_ID, fresh);
    const headers = { "CF-Connecting-IP": "203.0.113.9" };
    for (let i = 0; i < RATE_LIMIT_PER_IP; i++) {
      const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: "nope" }, headers);
      expect(res.status).toBe(401);
    }
    const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: fresh }, headers);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).not.toBeNull();
  });

  test("503 and no cookie when the attempt cannot be counted, while a cookie still works", async () => {
    const { app, metadata, deps } = await siteFixture();
    await protect(metadata, ASSET_ID, "limiter-down-password");
    const form = () => submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: "limiter-down-password" });
    const cookie = cookieFrom(await form());
    await protect(metadata, SINGLE_FILE_ID, "limiter-down-password-2");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(deps.requestLimits, "take").mockRejectedValue(new Error("database is locked"));
    const posted = await submit(app, `/files/${SINGLE_FILE_ID}/_serve/auth`, { password: "limiter-down-password-2" });
    const sent = await app.request(`/files/${SINGLE_FILE_ID}`, { headers: basic("limiter-down-password-2") });
    for (const res of [posted, sent]) {
      expect([res.status, res.headers.get("Set-Cookie"), res.headers.get("Cache-Control")]).toEqual([503, null, "no-store"]);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    expect((await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookie } })).status).toBe(200);
    log.mockRestore();
  });

  test("there is no auth endpoint on a public asset", async () => {
    const { app } = await siteFixture();
    const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: PASSWORD });
    expect(res.status).toBe(404);
  });

  test("an archive entry named _serve/auth cannot shadow the endpoint", async () => {
    const { app, storage, metadata } = await protectedFixture();
    // A real file at exactly that path inside the archive.
    await storage.put(
      `assets/${ASSET_ID}/v/${VERSION_ID}/files/_serve/auth`,
      new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("gotcha")); c.close(); } }),
      "text/plain",
      6,
    );
    const res = await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: PASSWORD, next: "/" });
    // The POST route wins: the file is only ever reachable on GET.
    expect(res.status).toBe(303);
    expect(metadata.protectionCalls).toBeGreaterThan(0);
  });
});

describe("guessing over HTTP", () => {
  /** Refuses what Workers KV refuses. */
  class StrictKeyValue extends MemoryKeyValue {
    override async put(key: string, value: string, options?: { ttlSeconds?: number }) {
      if ((options?.ttlSeconds ?? 60) < 60) throw new Error("expiration_ttl must be at least 60");
      return super.put(key, value, options);
    }
  }

  async function guesses(count: number, address: (i: number) => string, together = false) {
    const { app, metadata } = await siteFixture({ deps: { cache: new StrictKeyValue() } });
    await protect(metadata, ASSET_ID, PASSWORD);
    const one = async (i: number) =>
      (await app.request(`/files/${ASSET_ID}`, { headers: { ...basic(`guess-${i}`), "CF-Connecting-IP": address(i) } })).status;
    const statuses: number[] = [];
    if (together) return { statuses: await Promise.all(Array.from({ length: count }, (_, i) => one(i))), one };
    for (let i = 0; i < count; i++) statuses.push(await one(i));
    return { statuses, one };
  }
  const checked = (statuses: number[]) => statuses.filter((status) => status !== 429).length;

  test("from the addresses of one IPv6 /64", async () => {
    const { statuses } = await guesses(40, (i) => `2001:db8:1:2::${(i + 1).toString(16)}`);
    expect(checked(statuses)).toBe(RATE_LIMIT_PER_IP);
  });

  test("with 500 requests at once", async () => {
    const { statuses } = await guesses(500, () => "203.0.113.20", true);
    expect(checked(statuses)).toBe(RATE_LIMIT_PER_IP);
  });

  test("in the last minute of a window", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    try {
      const { statuses, one } = await guesses(1, () => "203.0.113.21");
      vi.setSystemTime(Date.now() + 15 * 60_000 - 30_000);
      for (let i = 1; i < 40; i++) statuses.push(await one(i));
      expect(checked(statuses)).toBe(RATE_LIMIT_PER_IP);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("every URL form obeys the check", () => {
  test("a password protects site paths and queries on both hosts", async () => {
    const { app, storage } = await protectedFixture();
    await seedEntry(storage, "_thumbs/md.webp", "site image", "image/webp");
    for (const { base, headers } of SITE_URLS) {
      for (const [path, body] of [["_thumbs/md.webp", "site image"], ["index.html?thumb=x", INDEX_HTML]]) {
        const url = `${base}/${path}`;
        expect((await app.request(url, { headers })).status).toBe(401);
        const ok = await app.request(url, { headers: { ...headers, ...basic(PASSWORD) } });
        expect([ok.status, await ok.text()]).toEqual([200, body]);
        expect(ok.headers.get("Cache-Control")).toContain("private");
      }
    }
  });

  test("Range requests", async () => {
    const { app } = await protectedFixture();
    const headers = { Range: "bytes=0-4" };
    expect((await app.request(`/files/${ASSET_ID}/site.zip`, { headers })).status).toBe(401);
    const ok = await app.request(`/files/${ASSET_ID}/site.zip`, {
      headers: { ...headers, ...basic(PASSWORD) },
    });
    expect(ok.status).toBe(206);
  });

  test("HEAD", async () => {
    const { app } = await protectedFixture();
    expect((await app.request(`/files/${ASSET_ID}`, { method: "HEAD" })).status).toBe(401);
    const ok = await app.request(`/files/${ASSET_ID}`, { method: "HEAD", headers: basic(PASSWORD) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toContain("private");
  });

  test("the directory redirect", async () => {
    const { app } = await protectedFixture();
    expect((await app.request(`http://localhost/files/${ASSET_ID}/docs`)).status).toBe(401);
    const ok = await app.request(`http://localhost/files/${ASSET_ID}/docs`, {
      headers: basic(PASSWORD),
    });
    expect(ok.status).toBe(301);
  });

  test("the version-ID URL, which is a different ID for the same asset", async () => {
    const { app } = await protectedFixture();
    expect((await app.request(`/files/${VERSION_ID}`)).status).toBe(401);
    const ok = await app.request(`/files/${VERSION_ID}`, { headers: basic(PASSWORD) });
    expect(ok.status).toBe(200);
    // Pinned and protected: still a year, but never in a shared cache.
    expect(ok.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
  });

  test("the asset-ID site host", async () => {
    const { app } = await protectedFixture();
    const host = `${ASSET_ID}${SUFFIX}`;
    const res = await app.request(`http://${host}/`, { headers: { Host: host, ...BROWSER } });
    expect(res.status).toBe(401);
    const html = await res.text();
    // On a site host the form posts to the host's own root, and `next` is the
    // path the visitor actually typed — not the rewritten /files/{id} one.
    expect(html).toContain('action="/_serve/auth"');
    expect(html).toContain('value="/"');
    expect(html).not.toContain(`/files/${ASSET_ID}`);

    const ok = await app.request(`http://${host}/`, { headers: { Host: host, ...basic(PASSWORD) } });
    expect(ok.status).toBe(200);
  });

  test("a named site host", async () => {
    const { app, auth, metadata } = await protectedFixture();
    const claimed = await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "flood-map" }),
    });
    expect(claimed.status).toBe(201);

    const host = `flood-map${SUFFIX}`;
    expect((await app.request(`http://${host}/`, { headers: { Host: host } })).status).toBe(401);

    // The form, posted on the site host, comes back through the middleware's
    // rewrite and sets a cookie scoped to the whole origin.
    const posted = await submit(app, `http://${host}/_serve/auth`, { password: PASSWORD, next: "/docs/" }, { Host: host });
    expect(posted.status).toBe(303);
    expect(posted.headers.get("Location")).toBe("/docs/");
    for (const next of ["/\t/other.example", `/files/${ASSET_ID}//other.example`, `/files/${ASSET_ID}/.//other.example`]) {
      const res = await submit(app, `http://${host}/_serve/auth`, { password: PASSWORD, next }, { Host: host });
      expect([res.status, res.headers.get("Location")]).toEqual([303, "/"]);
    }
    const setCookie = posted.headers.get("Set-Cookie") ?? "";
    expect(setCookie.startsWith(`${SITE_COOKIE}=`)).toBe(true);
    expect(setCookie).toContain("Path=/;");
    // The test request is plain http, and `__Host-` still needs Secure.
    expect(setCookie).toContain("Secure");

    const cookie = cookieFrom(posted);
    const ok = await app.request(`http://${host}/`, { headers: { Host: host, Cookie: cookie } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe(INDEX_HTML);
    expect(metadata.protectionCalls).toBeGreaterThan(0);

    // Each host form reads only its own cookie name.
    const value = cookie.slice(cookie.indexOf("=") + 1);
    const wrongName = await app.request(`http://${host}/`, { headers: { Host: host, Cookie: `${APEX_COOKIE}=${value}` } });
    expect(wrongName.status).toBe(401);
  });
});

describe("the password form, sent as a browser sends it", () => {
  const CUSTOM = "maps.example.org";

  async function namedFixture() {
    const f = await protectedFixture();
    const host = {
      assetId: ASSET_ID, projectId: PROJECT_ID, previews: true, previewsOriginal: true, disabledAt: null, verifiedAt: 1,
      releasedAt: null, createdAt: 1, createdBy: null, verificationToken: null, certificateStatus: null,
    };
    await f.siteHosts.insert({ ...host, hostname: `flood-map${SUFFIX}`, kind: "subdomain" });
    await f.siteHosts.insert({ ...host, hostname: CUSTOM, kind: "custom" });
    return f;
  }

  test.each([
    ["the asset's path", "localhost", `/files/${ASSET_ID}`],
    ["the version's path", "localhost", `/files/${VERSION_ID}`],
    ["the asset's host", `${ASSET_ID}${SUFFIX}`, ""],
    ["the version's host", `${VERSION_ID}${SUFFIX}`, ""],
    ["the named host", `flood-map${SUFFIX}`, ""],
    ["the named host of a version", `v1--flood-map${SUFFIX}`, ""],
    ["the named host of the latest version", `latest--flood-map${SUFFIX}`, ""],
    ["a custom domain", CUSTOM, ""],
  ])("on %s it lets the visitor in and back to the page", async (_, host, root) => {
    const { app } = await namedFixture();
    const page = `${root}/docs/?q=1`;
    const get = (headers: Record<string, string>) => app.request(`http://${host}${page}`, { headers: { Host: host, ...BROWSER, ...headers } });

    const challenge = await get({});
    expect(challenge.status).toBe(401);
    const html = await challenge.text();
    const [action, next] = [/action="([^"]*)"/, /name="next" value="([^"]*)"/].map((part) => part.exec(html)?.[1]);
    expect(next).toBe(page);

    const wrong = await submit(app, `http://${host}${action}`, { password: "wrong password", next: next! }, { Host: host });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain(`action="${action}"`);

    const posted = await submit(app, `http://${host}${action}`, { password: PASSWORD, next: next! }, { Host: host });
    expect([posted.status, posted.headers.get("Location")]).toEqual([303, page]);
    // A browser sends the cookie only below its path.
    const path = /Path=([^;]*)/.exec(posted.headers.get("Set-Cookie")!)![1];
    expect(page.startsWith(path)).toBe(true);
    expect((await get({ Cookie: cookieFrom(posted) })).status).toBe(200);
    // Without a page to go back to, it is the root of the same site.
    const bare = await submit(app, `http://${host}${action}`, { password: PASSWORD }, { Host: host });
    expect(bare.headers.get("Location")).toBe(`${root}/`);
  });

  test.each([ASSET_ID, VERSION_ID])("there is none at %s when the asset has no password", async (id) => {
    const { app } = await siteFixture();
    for (const [host, path] of [["localhost", `/files/${id}/_serve/auth`], [`${id}${SUFFIX}`, "/_serve/auth"]]) {
      expect((await submit(app, `http://${host}${path}`, { password: PASSWORD }, { Host: host })).status).toBe(404);
    }
  });

  test("wrong passwords count for the asset, whichever of its IDs they were sent to", async () => {
    const fresh = "limiter-either-id-password";
    const { app, metadata } = await siteFixture();
    await protect(metadata, ASSET_ID, fresh);
    const headers = { "CF-Connecting-IP": "192.0.2.7" };
    for (let i = 0; i < RATE_LIMIT_PER_IP; i++) await submit(app, `/files/${i % 2 ? ASSET_ID : VERSION_ID}/_serve/auth`, { password: "wrong password" }, headers);
    for (const id of [ASSET_ID, VERSION_ID]) {
      expect((await submit(app, `/files/${id}/_serve/auth`, { password: fresh }, headers)).status).toBe(429);
    }
  });
});

describe("CORS", () => {
  const preflight = (app: TestApp, id: string, origin: string, host?: string) =>
    app.request(host ? `http://${host}/` : `/files/${id}`, {
      method: "OPTIONS",
      headers: {
        Origin: origin, "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-anything",
        ...(host ? { Host: host } : {}),
      },
    });

  test("a preflight credentials trusted origins only, whatever the asset's mode", async () => {
    const { app, metadata } = await siteFixture({ deps: { credentialedOrigins: [LISTED_ORIGIN] } });
    for (const mode of ["public", "password"]) {
      if (mode === "password") await protect(metadata, ASSET_ID, PASSWORD);
      for (const origin of [OWN_ORIGIN, LISTED_ORIGIN]) {
        const res = await preflight(app, ASSET_ID, origin);
        expect(res.status).toBe(204);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
        expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
        expect(res.headers.get("Vary")).toContain("Origin");
      }
      for (const origin of ["https://evil.example", "null"]) {
        const res = await preflight(app, ASSET_ID, origin);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      }
      const res = await preflight(app, ASSET_ID, OWN_ORIGIN);
      // Fixed, not echoed from Access-Control-Request-Headers.
      expect(res.headers.get("Access-Control-Allow-Headers"))
        .toBe("range, if-none-match, if-modified-since, authorization, x-serve-token");
      expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");
    }
  });

  test("a cookie read is credentialed for the own origin, and for nobody else", async () => {
    const { app } = await protectedFixture();
    const cookie = cookieFrom(
      await submit(app, `/files/${ASSET_ID}/_serve/auth`, { password: PASSWORD, next: "/" }),
    );
    const own = await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookie, Origin: OWN_ORIGIN } });
    expect(own.status).toBe(200);
    expect(own.headers.get("Access-Control-Allow-Origin")).toBe(OWN_ORIGIN);
    expect(own.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(own.headers.get("Vary")).toContain("Origin");
    expect(own.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");

    for (const origin of ["https://evil.example", "null"]) {
      const res = await app.request(`/files/${ASSET_ID}`, { headers: { Cookie: cookie, Origin: origin } });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
  });

  test("on a site host the own origin is BASE_URL's scheme plus the request host", async () => {
    const { app } = await protectedFixture();
    const host = `${ASSET_ID}${SUFFIX}`;
    const posted = await submit(app, `http://${host}/_serve/auth`, { password: PASSWORD, next: "/" }, { Host: host });
    const cookie = cookieFrom(posted);
    // The request URL reads http:// (a TLS proxy in front); BASE_URL says https.
    const ok = await app.request(`http://${host}/`, {
      headers: { Host: host, Cookie: cookie, Origin: `https://${host}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(`https://${host}`);
    expect(ok.headers.get("Access-Control-Allow-Credentials")).toBe("true");

    for (const origin of [`http://${host}`, OWN_ORIGIN, `https://sibling${SUFFIX}`]) {
      const res = await app.request(`http://${host}/`, { headers: { Host: host, Cookie: cookie, Origin: origin } });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    }
  });

  test("a challenge is readable cross-origin, without credentials", async () => {
    const { app } = await protectedFixture();
    const res = await app.request(`/files/${ASSET_ID}`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });
});

describe("SIGNING_SECRET is required", () => {
  test("serving a protected asset fails closed with 503", async () => {
    const f = await siteFixture({ deps: { signingSecret: undefined } });
    await protect(f.metadata, ASSET_ID, PASSWORD);
    const res = await f.app.request(`/files/${ASSET_ID}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "SIGNING_SECRET not configured" });
    // Even with the right password: no secret, no cookie, no promise.
    expect((await f.app.request(`/files/${ASSET_ID}`, { headers: basic(PASSWORD) })).status).toBe(503);
  });

  test("PATCH returns 501 when the server cannot set a password", async () => {
    const { app, auth } = await siteFixture({ deps: { signingSecret: undefined } });
    const res = await patchAccess(app, auth, ASSET_ID, { access: "password", password: PASSWORD });
    const problem = await expectProblem(res, 501, "password_protection_unavailable");
    expect(problem).toEqual(withDetail("Password protection is not configured", 501));
  });
});

function patchAccess(
  app: TestApp,
  auth: Record<string, string>,
  id: string,
  body: unknown,
) {
  return app.request(`/api/v1/assets/${id}`, {
    method: "PATCH",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/v1/assets/:id { access }", () => {
  test("an editor protects a site asset, and it takes effect", async () => {
    const { app, auth } = await siteFixture();
    const res = await patchAccess(app, auth, ASSET_ID, { access: "password", password: PASSWORD });
    expect(res.status).toBe(200);
    const { asset } = await res.json() as { asset: { access?: string } };
    expect(asset.access).toBe("password");
    expect((await app.request(`/files/${ASSET_ID}`)).status).toBe(401);
    expect((await app.request(`/files/${ASSET_ID}`, { headers: basic(PASSWORD) })).status).toBe(200);
  });

  test("`public` takes it off again", async () => {
    const { app, auth } = await siteFixture();
    await patchAccess(app, auth, ASSET_ID, { access: "password", password: PASSWORD });
    const res = await patchAccess(app, auth, ASSET_ID, { access: "public" });
    expect(res.status).toBe(200);
    expect((await app.request(`/files/${ASSET_ID}`)).status).toBe(200);
  });

  test("protection is for site (archive) assets only", async () => {
    const { app, auth } = await siteFixture();
    const res = await patchAccess(app, auth, SINGLE_FILE_ID, {
      access: "password", password: PASSWORD,
    });
    expect(await expectProblem(res, 400, "asset_not_archive")).toEqual(withDetail("protection is available for site (archive) assets only"));
  });

  test("a demo asset cannot be protected", async () => {
    // The plain fixture's assets carry no projectId: they are demo assets.
    // Asserted against the use case rather than through the route, because a
    // demo asset is reachable only by its own session and the ownership check
    // would answer 404 before the rule under test was reached.
    const { metadata } = await fixture();
    const demo = metadata.assets.get(ASSET_ID)!;
    expect(demo.projectId).toBeUndefined();
    const result = await setAssetAccess(
      metadata,
      demo,
      { access: "password", password: PASSWORD },
      { signingSecret: "secret", iterations: TEST_ITERATIONS },
    );
    expect(result).toEqual({
      ok: false, code: "asset_without_project", detail: "protection requires a project asset",
    });
    expect(metadata.protection.has(ASSET_ID)).toBe(false);
  });

  test("a short password is rejected by the schema", async () => {
    const { app, auth } = await siteFixture();
    const res = await patchAccess(app, auth, ASSET_ID, { access: "password", password: "short" });
    expect(res.status).toBe(400);
  });

  test("a password without `access: password` is rejected", async () => {
    const { app, auth } = await siteFixture();
    expect((await patchAccess(app, auth, ASSET_ID, { password: PASSWORD })).status).toBe(400);
    expect((await patchAccess(app, auth, ASSET_ID, { access: "public", password: PASSWORD })).status).toBe(400);
    await expectProblem(await patchAccess(app, auth, ASSET_ID, { access: "password" }), 400, "invalid_request", "password");
  });

  test("a viewer may not protect an asset", async () => {
    const { app, auth } = await siteFixture({ role: "viewer" });
    const res = await patchAccess(app, auth, ASSET_ID, { access: "password", password: PASSWORD });
    expect(res.status).toBe(404);
  });
});

describe("the hash never leaves the server", () => {
  test("no password field appears in any asset response", async () => {
    const { app, auth } = await siteFixture();
    const patched = await patchAccess(app, auth, ASSET_ID, {
      access: "password", password: PASSWORD,
    });

    const responses = [
      patched,
      await app.request(`/api/v1/assets/${ASSET_ID}`, { headers: auth }),
      await app.request(`/api/v1/projects/p1/assets`, { headers: auth }),
    ];

    for (const res of responses) {
      const body = await res.text();
      expect(body).not.toContain("passwordHash");
      expect(body).not.toContain("passwordSalt");
      expect(body).not.toContain("passwordVersion");
      expect(body).not.toContain("pbkdf2");
      expect(body).not.toContain(PASSWORD);
    }
  });
});

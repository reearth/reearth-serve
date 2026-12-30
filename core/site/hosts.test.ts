import { withDetail } from "../errors.testing";
/**
 * The named-sites API and its use cases (ADR-013 B2, B3, B6), exercised
 * through the real app: routing, zod validation, authorization, the store and
 * the resolver all take part, so a change that breaks the wiring fails here
 * rather than in e2e.
 */
import { describe, expect, test, vi } from "vitest";
// The API's view of a row (with `url`, without the internal columns), not the
// store's — these assertions are about what a caller receives.
import type { SiteHost } from "../../shared/api";
import { ASSET_ID, fixture, SINGLE_FILE_ID } from "../../adapters/memory/fixture";
import {
  PROJECT_ID, siteFixture, SUFFIX, token, USER, type SiteApp,
} from "../../adapters/memory/site-fixture";
import { ENTRY_CACHE_CONTROL, PINNED_CACHE_CONTROL } from "../file/caching";
import { SITE_PREVIEW_HEADER } from "./middleware";
import { NAME_ERRORS } from "./names";
import { SITE_HOST_QUOTA } from "./repository";
import { CUSTOM_DOMAIN_COOLDOWN_MS, SITE_HOST_ERRORS, claimSiteHost, purgeReleasedCustomDomains } from "./usecase";

type App = SiteApp;

function claim(app: App, auth: Record<string, string>, body: unknown, id = ASSET_ID) {
  return app.request(`/api/v1/assets/${id}/hosts`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A request to a named site host: only the Host header distinguishes it. */
function site(label: string, path = "/"): [string, RequestInit] {
  return [`http://${label}${SUFFIX}${path}`, { headers: { Host: `${label}${SUFFIX}` } }];
}

describe("POST /assets/:id/hosts", () => {
  test("an editor claims a name and gets the row and the site URL", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    const res = await claim(app, auth, { hostname: "flood-map" });
    expect(res.status).toBe(201);
    const body = await res.json() as { host: SiteHost; siteUrl: string };
    expect(body.host).toMatchObject({
      hostname: `flood-map${SUFFIX}`,
      assetId: ASSET_ID,
      projectId: PROJECT_ID,
      kind: "subdomain",
      previews: false,
      releasedAt: null,
    });
    // The scheme follows BASE_URL (https://example.test in the fixture).
    expect(body.siteUrl).toBe(`https://flood-map${SUFFIX}/`);
    expect(body.host.url).toBe(body.siteUrl);
    // Internal-only columns stay out of the API. `verifiedAt` is shown since
    // B5 — it is how a custom domain reports whether it resolves — but on a
    // subdomain there is nothing to verify, so it is null.
    expect(body.host).not.toHaveProperty("createdBy");
    expect(body.host).not.toHaveProperty("verificationToken");
    expect(body.host.verifiedAt).toBeNull();
    expect(body.host.certificateStatus).toBeNull();
    // Nothing to publish for a name under our own suffix.
    expect(body).not.toHaveProperty("verification");
    expect(siteHosts.hosts.get(`flood-map${SUFFIX}`)?.createdBy).toBe(USER);
  });

  test("the full host round-trips as well as the bare label", async () => {
    const { app, auth } = await siteFixture();
    const res = await claim(app, auth, { hostname: `FLOOD-MAP${SUFFIX}` });
    expect(res.status).toBe(201);
    expect((await res.json() as { host: SiteHost }).host.hostname).toBe(`flood-map${SUFFIX}`);
  });

  test("the 50-character limit counts only the label", async () => {
    const { app, auth } = await siteFixture();
    const name = "Z".repeat(50);
    expect((await claim(app, auth, { hostname: name + SUFFIX })).status).toBe(201);
    const tooLong = await claim(app, auth, { hostname: name + "Z" + SUFFIX });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toEqual(withDetail(expect.stringContaining("3–50")));
  });

  test("a viewer cannot claim; an editor can", async () => {
    const viewer = await siteFixture({ role: "viewer" });
    const lookup = vi.spyOn(viewer.siteHosts, "find");
    const denied = await claim(viewer.app, viewer.auth, { hostname: "flood-map" });
    // 404, not 403: the same answer the rest of the asset API gives, so it
    // does not confirm the asset to someone who may not act on it.
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(withDetail("Asset not found", denied.status, "asset_not_found"));
    expect(lookup).not.toHaveBeenCalled();
    expect(viewer.siteHosts.hosts.size).toBe(0);

    const editor = await siteFixture({ role: "editor" });
    expect((await claim(editor.app, editor.auth, { hostname: "flood-map" })).status).toBe(201);
  });

  test("an anonymous caller cannot claim a project asset's name", async () => {
    const { app } = await siteFixture();
    expect((await claim(app, {}, { hostname: "flood-map" })).status).toBe(404);
  });

  test("a demo (session-scoped) asset cannot hold a name", async () => {
    const f = await fixture({ siteHostSuffix: SUFFIX });
    // Session IDs are 16 hex characters; the session middleware rejects
    // anything else before a handler sees it.
    const sessionId = "00000000000000ab";
    const asset = f.metadata.assets.get(ASSET_ID)!;
    f.metadata.assets.set(ASSET_ID, { ...asset, sessionId });
    (f.deps.sessions as unknown as { sessions: Map<string, unknown> })
      .sessions.set(sessionId, { id: sessionId, createdAt: 0, expiresAt: Date.now() + 1e6 });

    const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/hosts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Id": sessionId },
      body: JSON.stringify({ hostname: "flood-map" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(withDetail(SITE_HOST_ERRORS.projectRequired, res.status, "asset_without_project"));
  });

  test("a single-file asset has no site, so it cannot be named", async () => {
    const { app, auth } = await siteFixture();
    const res = await claim(app, auth, { hostname: "some-geojson" }, SINGLE_FILE_ID);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(withDetail(SITE_HOST_ERRORS.archiveRequired, res.status, "asset_not_archive"));
  });

  test("claiming is unavailable where the server has no site-host suffix", async () => {
    const { app, auth } = await siteFixture({ suffix: undefined });
    const res = await claim(app, auth, { hostname: "flood-map" });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual(withDetail(SITE_HOST_ERRORS.notEnabled, res.status, "site_hosts_unavailable"));
    // Reading still works — enabling the feature later must not lose rows.
    expect((await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, { headers: auth })).status).toBe(200);
  });

  test("the validation errors reach the caller verbatim", async () => {
    const { app, auth } = await siteFixture();
    const errorFor = async (hostname: string) => {
      const res = await claim(app, auth, { hostname });
      expect(res.status).toBe(400);
      const { code, detail } = await res.json() as { code: string; detail: string };
      expect(code).toBe(detail === NAME_ERRORS.format ? "name_invalid" : "name_reserved");
      return detail;
    };

    expect(await errorFor("ab")).toBe(NAME_ERRORS.format);
    expect(await errorFor("v3--map")).toBe(NAME_ERRORS.format);
    expect(await errorFor("-map-")).toBe(NAME_ERRORS.format);
    expect(await errorFor("www")).toBe(NAME_ERRORS.reserved);
    expect(await errorFor("api-v2")).toBe(NAME_ERRORS.reserved);
    expect(await errorFor("latest")).toBe(NAME_ERRORS.reserved);
    expect(await errorFor(ASSET_ID)).toBe(NAME_ERRORS.reserved);
  });

  test("a name already claimed is taken", async () => {
    const { app, auth } = await siteFixture();
    expect((await claim(app, auth, { hostname: "flood-map" })).status).toBe(201);
    const again = await claim(app, auth, { hostname: "flood-map" });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual(withDetail(NAME_ERRORS.taken, again.status, "name_taken"));
  });

  test.each(["free", "active", "disabled", "recent release", "old release", "same project", "verified custom"] as const)(
    "a name outside the asset is hidden on asset routes (%s)", async (state) => {
      const { app, auth, siteHosts } = await siteFixture();
      const custom = state === "verified custom";
      const hostname = custom ? "map.example.test" : `harbor${SUFFIX}`;
      const kind = custom ? "custom" : "subdomain";
      const path = `/api/v1/assets/${ASSET_ID}/hosts/${hostname}`;
      const releasedAt = state === "old release" ? 1 : state === "recent release" ? Date.now() : null;
      if (state !== "free") {
        siteHosts.hosts.set(hostname, {
          hostname, kind, projectId: state === "same project" ? PROJECT_ID : "p2",
          assetId: releasedAt === null ? "00000000000000b2" : null, releasedAt,
          disabledAt: state === "disabled" ? 1 : null, previews: false, createdAt: 1, createdBy: null,
          verifiedAt: custom ? 1 : null, verificationToken: custom ? "example" : null, certificateStatus: null,
        });
      }
      const headers = { ...auth, "Content-Type": "application/json" };
      for (const response of [
        await app.request(path, { headers }),
        await app.request(path, { headers, method: "PATCH", body: JSON.stringify({ previews: true }) }),
        await app.request(path + "/verify", { headers, method: "POST" }),
        await app.request(path, { headers, method: "DELETE" }),
      ]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ title: "Not Found", status: 404, code: "host_not_found", detail: "Host not found" });
      }
      const res = await claim(app, auth, { hostname, kind });
      if (state === "free") {
        expect(res.status).toBe(201);
      } else {
        expect(res.status).toBe(409);
        expect(res.headers.has("Retry-After")).toBe(false);
        expect(await res.json()).toEqual({
          title: "Conflict", status: 409, code: "name_taken", detail: NAME_ERRORS.taken,
        });
      }
    },
  );

  test("a concurrent claim and a later claim receive the same conflict", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    const body = { hostname: "harbor" };
    expect((await claim(app, auth, body)).status).toBe(201);
    vi.spyOn(siteHosts, "find").mockResolvedValueOnce(null);
    const raced = await claim(app, auth, body);
    const later = await claim(app, auth, body);
    expect(raced.status).toBe(409);
    expect(await raced.json()).toEqual(await later.json());
  });

  test.each([
    ["harbor", 0, 409, "name_taken", NAME_ERRORS.taken],
    ["harbor", 19, 409, "name_taken", NAME_ERRORS.taken],
    ["inlet", 19, 404, "asset_not_found", "Asset not found"],
  ])("refuses harbor after %s joins %i names and the target asset is deleted", async (name, count, status, code, detail) => {
    const { app, auth, siteHosts, metadata } = await siteFixture();
    const other = "00000000000000b2";
    metadata.assets.set(other, { ...metadata.assets.get(ASSET_ID)!, id: other });
    const add = (hostname: string) => claim(app, auth, { hostname }, other);
    for (let i = 0; i < count; i++) await add(`site-${i}`);
    vi.spyOn(siteHosts, "find").mockImplementationOnce(async () => {
      expect((await add(name)).status).toBe(201);
      metadata.assets.delete(ASSET_ID);
      return null;
    });
    const res = await claim(app, auth, { hostname: "harbor" });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(withDetail(detail, status, code));
  });

  test("several names may point at one asset", async () => {
    const { app, auth } = await siteFixture();
    expect((await claim(app, auth, { hostname: "harbor" })).status).toBe(201);
    expect((await claim(app, auth, { hostname: "flood-map" })).status).toBe(201);
    const list = await (await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, { headers: auth })).json();
    expect((list as { hosts: SiteHost[] }).hosts.map((h) => h.hostname)).toEqual([
      `harbor${SUFFIX}`, `flood-map${SUFFIX}`,
    ]);
  });

  test("the last slot goes to one of two concurrent claims", async () => {
    const { siteHosts: hosts, metadata } = await siteFixture();
    const asset = metadata.assets.get(ASSET_ID)!;
    const add = (hostname: string) => claimSiteHost({ hosts, suffix: SUFFIX }, { asset, hostname, userId: USER });
    for (let i = 1; i < SITE_HOST_QUOTA; i++) await add(`site-${i}`);
    const results = await Promise.all([add("harbor"), add("inlet")]);
    expect(results).toMatchObject([
      { ok: true },
      { ok: false, code: "limit_reached", detail: "project has reached its limit of 20 site names" },
    ]);
    expect(hosts.hosts.size).toBe(20);
  });

  test("the per-project quota bounds squatting", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    for (let i = 0; i < SITE_HOST_QUOTA; i++) {
      expect((await claim(app, auth, { hostname: `site-number-${i}` })).status).toBe(201);
    }
    const over = await claim(app, auth, { hostname: "one-too-many" });
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual(withDetail(SITE_HOST_ERRORS.quota, over.status, "limit_reached"));

    // Releasing one frees a slot even though the row is still held.
    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/site-number-0${SUFFIX}`, {
      method: "DELETE", headers: auth,
    });
    expect((await claim(app, auth, { hostname: "one-too-many" })).status).toBe(201);
    expect(siteHosts.hosts.size).toBe(SITE_HOST_QUOTA + 1);
  });
});

describe("GET /assets/:id/hosts and GET /projects/:id/hosts", () => {
  test("a viewer may list the asset's names", async () => {
    const editor = await siteFixture();
    await claim(editor.app, editor.auth, { hostname: "flood-map" });

    const res = await editor.app.request(`/api/v1/assets/${ASSET_ID}/hosts`, { headers: editor.auth });
    expect(res.status).toBe(200);
    expect((await res.json() as { hosts: SiteHost[] }).hosts).toHaveLength(1);

    const viewer = await siteFixture({ role: "viewer" });
    expect((await viewer.app.request(`/api/v1/assets/${ASSET_ID}/hosts`, { headers: viewer.auth })).status).toBe(200);
  });

  test("the project listing spans the project's assets", async () => {
    const { app, auth } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });

    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/hosts`, { headers: auth });
    expect(res.status).toBe(200);
    expect((await res.json() as { hosts: SiteHost[] }).hosts.map((h) => h.hostname))
      .toEqual([`flood-map${SUFFIX}`]);
  });

  test("the released filter keeps project read access and leaves the default list unchanged", async () => {
    const { app, auth, members } = await siteFixture();
    await claim(app, auth, { hostname: "harbor" });
    await claim(app, auth, { hostname: "inlet" });
    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/harbor`, { method: "DELETE", headers: auth });
    for (const member of members.members.values()) await members.save({ ...member, role: "viewer" });
    const path = `/api/v1/projects/${PROJECT_ID}/hosts`;
    const get = (query = "") => app.request(path + query, { headers: auth });
    const active = await (await get()).json();
    expect(active).toMatchObject({ hosts: [{ hostname: `inlet${SUFFIX}` }] });
    expect(await (await get("?released=false")).json()).toEqual(active);
    expect(await (await get("?released=true")).json()).toMatchObject({
      hosts: [{ hostname: `harbor${SUFFIX}`, assetId: null, releasedAt: expect.any(Number) }],
    });
    for (const value of ["", "1", "TRUE", "yes", "true&released=false"]) {
      expect((await get("?released=" + value)).status).toBe(400);
    }
    expect((await app.request(path + "?released=true")).status).toBe(401);
    const stranger = { Authorization: `Bearer ${await token("intruder")}` };
    expect((await app.request(path + "?released=true", { headers: stranger })).status).toBe(404);
  });

  test("a non-member sees no project and no names", async () => {
    const { app } = await siteFixture();
    const stranger = { Authorization: `Bearer ${await token("intruder")}` };
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/hosts`, { headers: stranger });
    expect(res.status).toBe(404);
  });

  test("a released name is not listed", async () => {
    const { app, auth } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/flood-map${SUFFIX}`, {
      method: "DELETE", headers: auth,
    });
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, { headers: auth });
    expect((await res.json() as { hosts: SiteHost[] }).hosts).toEqual([]);
  });
});

describe("the site host itself", () => {
  test("a claimed name serves the asset, and the claim invalidates a cached miss", async () => {
    const { app, auth } = await siteFixture();

    // Someone tries the name before it exists: 404, and the miss is cached.
    expect((await app.request(...site("flood-map"))).status).toBe(404);

    await claim(app, auth, { hostname: "flood-map" });

    const res = await app.request(...site("flood-map"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>site</title>");

    // Paths inside the site resolve the same way they do on the ID host.
    expect((await app.request(...site("flood-map", "/docs/"))).status).toBe(200);
  });

  test.each([
    ["z".repeat(51), NAME_ERRORS.format],
    ["z".repeat(63), NAME_ERRORS.format],
    ["abcdef0123456789abcd", NAME_ERRORS.reserved],
  ])("an existing name serves until release and cannot be reclaimed: %s", async (name, error) => {
    const { app, auth, siteHosts, cache } = await siteFixture();
    const hostname = name + SUFFIX;
    siteHosts.hosts.set(hostname, {
      hostname, assetId: ASSET_ID, projectId: PROJECT_ID, kind: "subdomain",
      verifiedAt: null, verificationToken: null, certificateStatus: null,
      disabledAt: null, previews: true, releasedAt: null, createdAt: 0, createdBy: USER,
    });

    const path = `/api/v1/assets/${ASSET_ID}/hosts`;
    const list = async () => (await app.request(path, { headers: auth })).json();
    expect(await list()).toMatchObject({ hosts: [{ hostname }] });
    for (const label of [name, `latest--${name}`, `v1--${name}`]) {
      const res = await app.request(...site(label));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>site</title>");
    }

    expect((await app.request(`${path}/${hostname}`, { method: "DELETE", headers: auth })).status).toBe(204);
    expect(await list()).toEqual({ hosts: [] });
    expect((await app.request(...site(name))).status).toBe(410);
    await purgeReleasedCustomDomains({ hosts: siteHosts, cache, suffix: SUFFIX }, {
      now: Date.now() + CUSTOM_DOMAIN_COOLDOWN_MS + 1,
    });
    expect((await app.request(...site(name))).status).toBe(410);
    const again = await claim(app, auth, { hostname });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual(withDetail(error));
  });

  test("a released host answers 410 until the project claims it again", async () => {
    const { app, auth } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    expect((await app.request(...site("flood-map"))).status).toBe(200);

    const released = await app.request(
      `/api/v1/assets/${ASSET_ID}/hosts/flood-map${SUFFIX}`,
      { method: "DELETE", headers: auth },
    );
    expect(released.status).toBe(204);

    const gone = await app.request(...site("flood-map"));
    expect(gone.status).toBe(410);
    expect(gone.headers.get("Content-Type")).toContain("text/html");
    expect(gone.headers.get("Cache-Control")).toBe("no-store");
    expect(gone.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(await gone.text()).toContain("This site has moved or been removed");

    expect((await claim(app, auth, { hostname: "flood-map" })).status).toBe(201);
    expect((await app.request(...site("flood-map"))).status).toBe(200);

    // The ID host is unaffected by any of this (B3).
    expect((await app.request(...site(ASSET_ID))).status).toBe(200);
  });

  test("releasing a name the asset does not hold is a 404", async () => {
    const { app, auth } = await siteFixture();
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/hosts/never-claimed${SUFFIX}`, {
      method: "DELETE", headers: auth,
    });
    expect(res.status).toBe(404);
  });

  test("an anonymous request cannot release a name", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    await claim(app, auth, { hostname: "harbor" });
    expect((await app.request(`/api/v1/assets/${ASSET_ID}/hosts/harbor`, { method: "DELETE" })).status).toBe(404);
    expect((await siteHosts.find(`harbor${SUFFIX}`))?.assetId).toBe(ASSET_ID);
  });

  test("a viewer cannot release", async () => {
    const editor = await siteFixture();
    await claim(editor.app, editor.auth, { hostname: "flood-map" });

    const viewer = await siteFixture({ role: "viewer" });
    // Same store? No — a second fixture. Claim there as well, through its own
    // editor-less API by seeding the store directly.
    viewer.siteHosts.hosts.set(`flood-map${SUFFIX}`, {
      hostname: `flood-map${SUFFIX}`, assetId: ASSET_ID, projectId: PROJECT_ID,
      kind: "subdomain", verifiedAt: null, verificationToken: null,
      certificateStatus: null, disabledAt: null, previews: false,
      releasedAt: null, createdAt: 0, createdBy: USER,
    });
    const res = await viewer.app.request(
      `/api/v1/assets/${ASSET_ID}/hosts/flood-map${SUFFIX}`,
      { method: "DELETE", headers: viewer.auth },
    );
    expect(res.status).toBe(404);
    expect(viewer.siteHosts.hosts.get(`flood-map${SUFFIX}`)?.releasedAt).toBeNull();
  });
});

describe("PATCH /assets/:id/hosts/:hostname", () => {
  function patch(app: App, auth: Record<string, string>, body: unknown, name = `flood-map${SUFFIX}`) {
    return app.request(`/api/v1/assets/${ASSET_ID}/hosts/${name}`, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("disabling takes the site down with a 503 page; enabling brings it back", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    expect((await app.request(...site("flood-map"))).status).toBe(200);

    const disabled = await patch(app, auth, { disabled: true });
    expect(disabled.status).toBe(200);
    const body = await disabled.json() as { host: SiteHost };
    expect(body.host.disabledAt).toEqual(expect.any(Number));
    expect(siteHosts.hosts.get(`flood-map${SUFFIX}`)?.disabledAt).toEqual(expect.any(Number));

    // The host says "held, not serving" — and the PATCH dropped the cached
    // resolution, so it says it on the very next request.
    const down = await app.request(...site("flood-map"));
    expect(down.status).toBe(503);
    expect(down.headers.get("Content-Type")).toContain("text/html");
    expect(down.headers.get("Cache-Control")).toBe("no-store");
    expect(down.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(down.headers.get("Retry-After")).toBe("3600");
    expect(await down.text()).toContain("This site is temporarily unavailable");

    // The name is still held: nobody else may claim it while it is down.
    const taken = await claim(app, auth, { hostname: "flood-map" });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual(withDetail(NAME_ERRORS.taken));

    // The ID host and /files/ are capability URLs, unaffected by publish state.
    expect((await app.request(...site(ASSET_ID))).status).toBe(200);
    expect((await app.request(`/files/${ASSET_ID}/`)).status).toBe(200);

    const enabled = await patch(app, auth, { disabled: false });
    expect(enabled.status).toBe(200);
    expect((await enabled.json() as { host: SiteHost }).host.disabledAt).toBeNull();
    expect((await app.request(...site("flood-map"))).status).toBe(200);
  });

  test("the previews flag is stored and reported", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });

    const res = await patch(app, auth, { previews: true });
    expect(res.status).toBe(200);
    expect((await res.json() as { host: SiteHost }).host).toMatchObject({ previews: true, previewsOriginal: true });
    expect(siteHosts.hosts.get(`flood-map${SUFFIX}`)?.previews).toBe(true);

    // Both switches in one request, each independent of the other.
    const both = await patch(app, auth, { disabled: true, previews: false });
    expect((await both.json() as { host: SiteHost }).host).toMatchObject({
      previews: false, previewsOriginal: false, disabledAt: expect.any(Number),
    });
  });

  test("an empty body is refused rather than silently doing nothing", async () => {
    const { app, auth } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    expect((await patch(app, auth, {})).status).toBe(400);
  });

  test("a released name cannot be updated: 409, not a revival", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/flood-map${SUFFIX}`, {
      method: "DELETE", headers: auth,
    });

    const res = await patch(app, auth, { disabled: false });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(withDetail(SITE_HOST_ERRORS.released, res.status, "name_released"));
    // Still released: the 410 page, not the site.
    expect(siteHosts.hosts.get(`flood-map${SUFFIX}`)?.releasedAt).toEqual(expect.any(Number));
    expect((await app.request(...site("flood-map"))).status).toBe(410);
  });

  test("a name the asset does not hold is a 404", async () => {
    const { app, auth } = await siteFixture();
    expect((await patch(app, auth, { disabled: true }, `never-claimed${SUFFIX}`)).status).toBe(404);
  });

  test("a viewer cannot disable a site", async () => {
    const editor = await siteFixture();
    await claim(editor.app, editor.auth, { hostname: "flood-map" });

    const viewer = await siteFixture({ role: "viewer" });
    viewer.siteHosts.hosts.set(`flood-map${SUFFIX}`, {
      hostname: `flood-map${SUFFIX}`, assetId: ASSET_ID, projectId: PROJECT_ID,
      kind: "subdomain", verifiedAt: null, verificationToken: null,
      certificateStatus: null, disabledAt: null, previews: false,
      releasedAt: null, createdAt: 0, createdBy: USER,
    });
    const res = await patch(viewer.app, viewer.auth, { disabled: true });
    expect(res.status).toBe(404);
    expect(viewer.siteHosts.hosts.get(`flood-map${SUFFIX}`)?.disabledAt).toBeNull();
  });

  test("an anonymous caller cannot disable a site", async () => {
    const { app, auth } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    expect((await patch(app, {}, { disabled: true })).status).toBe(404);
  });
});

describe("preview hosts (ADR-013 B4)", () => {
  const NAME = "flood-map";

  /**
   * The fixture's asset with a second version, both extracted, and previews
   * turned on for its name. `index.html` differs per version so a response can
   * be told apart by its body.
   */
  async function previewFixture(options: { previews?: boolean } = {}) {
    const f = await siteFixture();
    await claim(f.app, f.auth, { hostname: NAME });
    if (options.previews ?? true) {
      await f.app.request(`/api/v1/assets/${ASSET_ID}/hosts/${NAME}${SUFFIX}`, {
        method: "PATCH",
        headers: { ...f.auth, "Content-Type": "application/json" },
        body: JSON.stringify({ previews: true }),
      });
    }

    const v2 = "aaaabbbbccccdddd";
    f.versions.versions.set(v2, {
      id: v2, assetId: ASSET_ID, version: 2, filename: "site.zip",
      contentType: "application/zip", size: 3, createdAt: 10,
      type: "archive", status: "ready", fileCount: 1,
    });
    const html = "<!doctype html><title>v2</title>";
    await f.storage.put(
      `assets/${ASSET_ID}/v/${v2}/files/index.html`,
      new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(html)); c.close(); } }),
      "text/html; charset=utf-8",
      html.length,
    );
    // The asset has no active version pinned, so the file handler follows the
    // latest — which is now v2.
    return { ...f, v2, v2Html: html };
  }

  test("v1--, v2-- and latest-- each serve their own version", async () => {
    const { app, v2Html } = await previewFixture();

    const v1 = await app.request(...site(`v1--${NAME}`));
    expect(v1.status).toBe(200);
    expect(await v1.text()).toContain("<title>site</title>");

    const v2 = await app.request(...site(`v2--${NAME}`));
    expect(v2.status).toBe(200);
    expect(await v2.text()).toBe(v2Html);

    // `latest--` ignores nothing and simply follows the asset's newest version.
    const latest = await app.request(...site(`latest--${NAME}`));
    expect(latest.status).toBe(200);
    expect(await latest.text()).toBe(v2Html);

    // The bare name serves the same bytes as latest here, by a different route.
    const bare = await app.request(...site(NAME));
    expect(await bare.text()).toBe(v2Html);
  });

  test("the three forms get the three cache policies of A2", async () => {
    const { app } = await previewFixture();

    // `v{n}--` names a fixed version: immutable for a year.
    const pinned = await app.request(...site(`v1--${NAME}`));
    expect(pinned.headers.get("Cache-Control")).toBe(PINNED_CACHE_CONTROL);

    // `latest--` names a version ID too, but the host moves on the next
    // upload, so the HTML must be revalidated like any other entry document.
    const latest = await app.request(...site(`latest--${NAME}`));
    expect(latest.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);

    const bare = await app.request(...site(NAME));
    expect(bare.headers.get("Cache-Control")).toBe(ENTRY_CACHE_CONTROL);
  });

  test("every preview is noindex; the production name is not", async () => {
    const { app } = await previewFixture();
    expect((await app.request(...site(`v1--${NAME}`))).headers.get("X-Robots-Tag")).toBe("noindex");
    expect((await app.request(...site(`latest--${NAME}`))).headers.get("X-Robots-Tag")).toBe("noindex");
    expect((await app.request(...site(NAME))).headers.get("X-Robots-Tag")).toBeNull();
  });

  test("a visitor cannot pick their own cache policy with the internal header", async () => {
    const { app, v2 } = await previewFixture();
    // The header the middleware uses is stripped from the incoming request; a
    // version-ID host stays pinned however the visitor asks.
    const res = await app.request(`http://${v2}${SUFFIX}/`, {
      headers: { Host: `${v2}${SUFFIX}`, [SITE_PREVIEW_HEADER]: "latest" },
    });
    expect(res.headers.get("Cache-Control")).toBe(PINNED_CACHE_CONTROL);
  });

  test("previews are off until the name's owner turns them on", async () => {
    const { app } = await previewFixture({ previews: false });
    expect((await app.request(...site(`v1--${NAME}`))).status).toBe(404);
    expect((await app.request(...site(`latest--${NAME}`))).status).toBe(404);
    // The production name is unaffected.
    expect((await app.request(...site(NAME))).status).toBe(200);
  });

  test("turning previews off again takes the preview hosts down", async () => {
    const { app, auth } = await previewFixture();
    expect((await app.request(...site(`v1--${NAME}`))).status).toBe(200);

    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/${NAME}${SUFFIX}`, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ previews: false }),
    });
    // The PATCH drops the shared cache entry, so this is immediate.
    expect((await app.request(...site(`v1--${NAME}`))).status).toBe(404);
  });

  test("a disabled name's previews are 503 and a released name's are 410", async () => {
    const { app, auth } = await previewFixture();

    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/${NAME}${SUFFIX}`, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    });
    expect((await app.request(...site(`v1--${NAME}`))).status).toBe(503);

    await app.request(`/api/v1/assets/${ASSET_ID}/hosts/${NAME}${SUFFIX}`, {
      method: "DELETE", headers: auth,
    });
    expect((await app.request(...site(`latest--${NAME}`))).status).toBe(410);
  });

  test("a version the asset does not have, and a left side that is not one, are 404", async () => {
    const { app } = await previewFixture();
    for (const label of [`v9--${NAME}`, `v0--${NAME}`, `v01--${NAME}`, `staging--${NAME}`, `--${NAME}`]) {
      const res = await app.request(...site(label));
      expect(res.status, label).toBe(404);
      expect(res.headers.get("Cache-Control"), label).toBe("no-store");
    }
  });
});

describe("asset deletion and the cleanup cron", () => {
  test("deleting an asset releases its names rather than cascading them away", async () => {
    const { app, auth, siteHosts, metadata, projects } = await siteFixture();
    await claim(app, auth, { hostname: "flood-map" });
    await claim(app, auth, { hostname: "harbor" });

    const deleted = await app.request(`/api/v1/assets/${ASSET_ID}`, { method: "DELETE", headers: auth });
    expect(deleted.status).toBe(204);
    expect(metadata.assets.has(ASSET_ID)).toBe(false);
    expect((await app.request(`/api/v1/assets/${SINGLE_FILE_ID}`, { method: "DELETE", headers: auth })).status).toBe(204);
    expect(await projects.delete(PROJECT_ID)).toBe("deleted");

    await purgeReleasedCustomDomains({ hosts: siteHosts, suffix: SUFFIX }, { now: Date.now() + CUSTOM_DOMAIN_COOLDOWN_MS + 1 });
    expect(siteHosts.hosts.size).toBe(2);
    for (const host of siteHosts.hosts.values()) {
      expect(host.releasedAt).not.toBeNull();
      expect(host.assetId).toBeNull();
    }

    // The host says "gone", not "not found", and the name cannot be taken.
    const gone = await app.request(...site("flood-map"));
    expect(gone.status).toBe(410);
  });

  test("a custom domain can be claimed while cleanup removes its expired row", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    const hostname = "map.city.example.test";
    const body = { hostname, kind: "custom" };
    expect((await claim(app, auth, body)).status).toBe(201);
    const current = (await siteHosts.find(hostname))!;
    await siteHosts.update(current, { verifiedAt: 1 });
    await siteHosts.release(current, Date.now() - CUSTOM_DOMAIN_COOLDOWN_MS - 1);
    vi.spyOn(siteHosts, "find").mockImplementationOnce(async () => {
      const seen = siteHosts.hosts.get(hostname)!;
      expect(await purgeReleasedCustomDomains({ hosts: siteHosts, suffix: SUFFIX })).toEqual([hostname]);
      return seen;
    });
    expect((await claim(app, auth, body)).status).toBe(201);
    expect(await siteHosts.find(hostname)).toMatchObject({ assetId: ASSET_ID, releasedAt: null });
  });

  // The asset is read, then deleted (its names released), then the claim's
  // insert runs: the insert must refuse, or an active name would point at an
  // asset that no longer exists.
  test("a claim that races the asset's delete is a 404, not a dangling name", async () => {
    const { siteHosts, metadata } = await siteFixture();
    const asset = metadata.assets.get(ASSET_ID)!;
    metadata.assets.delete(ASSET_ID);

    const result = await claimSiteHost(
      { hosts: siteHosts, suffix: SUFFIX },
      { asset, hostname: "flood-map", userId: USER },
    );
    expect(result).toEqual({ ok: false, code: "asset_not_found", detail: "Asset not found" });
    expect(siteHosts.hosts.size).toBe(0);
  });
});

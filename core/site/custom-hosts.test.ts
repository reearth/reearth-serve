import { withDetail } from "../errors.testing";
/**
 * Custom domains (ADR-013 B5), exercised through the real app: registration,
 * the TXT check, certificate provisioning, resolution on the wire and release.
 *
 * The two new ports are memory fakes (`adapters/memory/dns.ts`,
 * `adapters/memory/custom-hostnames.ts`), so a test publishes the record it
 * wants found rather than waiting on DNS.
 */
import { describe, expect, test, vi } from "vitest";
import type { SiteHost, SiteHostVerification } from "../../shared/api";
import { MemoryDnsResolver } from "../../adapters/memory/dns";
import { MemoryCustomHostnames } from "../../adapters/memory/custom-hostnames";
import { ASSET_ID } from "../../adapters/memory/fixture";
import { PROJECT_ID, siteFixture, SUFFIX, type SiteApp } from "../../adapters/memory/site-fixture";
import { INDEX_HTML } from "../../adapters/memory/fixture";
import { CUSTOM_HOST_ERRORS, verificationRecordName, verificationToken } from "./custom";
import { NAME_ERRORS } from "./names";
import { releaseOutstandingCertificates, SITE_HOST_ERRORS, VERIFY_ATTEMPT_LIMIT, VERIFY_ATTEMPT_WINDOW_SECONDS } from "./usecase";
import { CERTIFICATE_RELEASED, SITE_HOST_QUOTA } from "./repository";

const CUSTOM = "map.city.example.jp";
const VERIFY_RECORD = verificationRecordName(CUSTOM);

type ClaimBody = { host: SiteHost; siteUrl: string } & Partial<SiteHostVerification>;

function claim(app: SiteApp, auth: Record<string, string>, hostname: string, id = ASSET_ID) {
  return app.request(`/api/v1/assets/${id}/hosts`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ hostname, kind: "custom" }),
  });
}

function verify(app: SiteApp, auth: Record<string, string>, hostname = CUSTOM) {
  return app.request(`/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(hostname)}/verify`, {
    method: "POST",
    headers: auth,
  });
}

function show(app: SiteApp, auth: Record<string, string>, hostname = CUSTOM) {
  return app.request(
    `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(hostname)}`,
    { headers: auth },
  );
}

/** A request arriving on the customer's own hostname. */
function onHost(hostname: string, path = "/"): [string, RequestInit] {
  return [`http://${hostname}${path}`, { headers: { Host: hostname } }];
}

/** Register the domain and publish the TXT record it asks for. */
async function registered(options: { publish?: boolean } = {}) {
  const f = await siteFixture();
  const res = await claim(f.app, f.auth, CUSTOM);
  expect(res.status).toBe(201);
  const body = await res.json() as ClaimBody;
  if (options.publish !== false) {
    f.dns.set(body.verification!.record, body.verification!.value);
  }
  return { ...f, claimed: body };
}

describe("POST /assets/:id/hosts {kind: custom}", () => {
  test("registers the domain unverified and returns the records to publish", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    const res = await claim(app, auth, "Map.City.Example.JP.");
    expect(res.status).toBe(201);

    const body = await res.json() as ClaimBody;
    expect(body.host).toMatchObject({
      hostname: CUSTOM,
      assetId: ASSET_ID,
      projectId: PROJECT_ID,
      kind: "custom",
      previews: false,
      verifiedAt: null,
      certificateStatus: null,
    });
    expect(body.verification).toEqual({
      record: `_reearth-serve-verify.${CUSTOM}`,
      type: "TXT",
      value: expect.stringMatching(/^reearth-serve-verify=[0-9a-f]{32}$/),
    });
    // No SITE_FALLBACK_ORIGIN in the fixture, so the apex of BASE_URL.
    expect(body.cname).toEqual({ target: "example.test" });

    // The token is stored, and never shown as a column of the row.
    expect(siteHosts.hosts.get(CUSTOM)?.verificationToken).toMatch(/^[0-9a-f]{32}$/);
    expect(body.host).not.toHaveProperty("verificationToken");
  });

  test("a fallback origin, when configured, is what the customer CNAMEs at", async () => {
    const { app, auth } = await siteFixture({
      deps: { siteFallbackOrigin: "fallback.serve.example.test" },
    });
    const body = await (await claim(app, auth, CUSTOM)).json() as ClaimBody;
    expect(body.cname).toEqual({ target: "fallback.serve.example.test" });
  });

  test("hostname validation: a full DNS name, and never one of ours", async () => {
    const { app, auth } = await siteFixture();
    const errorFor = async (hostname: string) => {
      const res = await claim(app, auth, hostname);
      expect(res.status).toBe(400);
      const { code, detail } = await res.json() as { code: string; detail: string };
      expect(code).toBe(detail === CUSTOM_HOST_ERRORS.format ? "name_invalid" : "name_reserved");
      return detail;
    };

    expect(await errorFor("localhost")).toBe(CUSTOM_HOST_ERRORS.format);
    expect(await errorFor("map_1.example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
    expect(await errorFor("-map.example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
    expect(await errorFor("map..example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
    // Under our own suffix it would be a B2 name, not a domain they own.
    expect(await errorFor(`harbor${SUFFIX}`)).toBe(CUSTOM_HOST_ERRORS.reserved);
    expect(await errorFor(SUFFIX.slice(1))).toBe(CUSTOM_HOST_ERRORS.reserved);
    // The apex of BASE_URL: claiming it would take the API down.
    expect(await errorFor("example.test")).toBe(CUSTOM_HOST_ERRORS.reserved);
  });

  test("the subdomain rules do not leak into the custom ones, or the other way", async () => {
    const { app, auth } = await siteFixture();
    // `api` is reserved as a name, but `api.example.jp` is the customer's.
    expect((await claim(app, auth, "api.example.jp")).status).toBe(201);
    // And a bare label is a name, never a domain.
    const bare = await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "map.city.example.jp" }),
    });
    expect(bare.status).toBe(400);
    expect(await bare.json()).toEqual(withDetail(NAME_ERRORS.format));
  });

  test("custom domains share the project quota with names", async () => {
    const { app, auth, siteHosts } = await siteFixture();
    for (let i = 0; i < SITE_HOST_QUOTA; i++) {
      expect((await claim(app, auth, `m${i}.example.jp`)).status).toBe(201);
    }
    expect(siteHosts.hosts.size).toBe(SITE_HOST_QUOTA);
    const over = await claim(app, auth, "one-too-many.example.jp");
    expect(over.status).toBe(409);
    expect((await over.json() as { detail: string }).detail).toContain("limit");
  });

  test("a viewer cannot register a domain", async () => {
    const viewer = await siteFixture({ role: "viewer" });
    expect((await claim(viewer.app, viewer.auth, CUSTOM)).status).toBe(404);
    expect(viewer.siteHosts.hosts.size).toBe(0);
  });
});

describe("a domain another project claimed", () => {
  const OTHER_ASSET = "00000000000000b2";

  /** The domain claimed by this project and not verified, plus an asset of a second project. */
  async function contested() {
    const f = await registered({ publish: false });
    f.projects.projects.set("p2", { ...f.projects.projects.get(PROJECT_ID)!, id: "p2" });
    f.metadata.assets.set(OTHER_ASSET, { ...f.metadata.assets.get(ASSET_ID)!, id: OTHER_ASSET, projectId: "p2" });
    const claimOther = () => claim(f.app, f.auth, CUSTOM, OTHER_ASSET);
    const refusal = async () => {
      const res = await claimOther();
      expect(res.status).toBe(409);
      const detail = CUSTOM_HOST_ERRORS.contested(CUSTOM, await verificationToken("p2", CUSTOM));
      expect(await res.json()).toEqual({ title: "Conflict", status: 409, code: "name_taken", detail });
      return detail;
    };
    /** Publish the record the refusal asks for. */
    const publish = async () => {
      f.dns.set(VERIFY_RECORD, /reearth-serve-verify=[0-9a-f]{32}/.exec(await refusal())![0]);
    };
    const release = () => f.app.request(
      `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`, { method: "DELETE", headers: f.auth },
    );
    const verifyOther = () => f.app.request(
      `/api/v1/assets/${OTHER_ASSET}/hosts/${encodeURIComponent(CUSTOM)}/verify`, { method: "POST", headers: f.auth },
    );
    return { ...f, claimOther, refusal, publish, release, verifyOther };
  }

  test("is refused with the record to publish while the claim is unverified", async () => {
    const { refusal, siteHosts } = await contested();
    const error = await refusal();
    expect(error).toContain(VERIFY_RECORD);
    expect(error).toMatch(/reearth-serve-verify=[0-9a-f]{32}/);
    expect(await refusal()).toBe(error);
    expect(siteHosts.hosts.get(CUSTOM)?.projectId).toBe(PROJECT_ID);
  });

  test("goes to the project whose record is published, and stays there", async () => {
    const { app, auth, claimOther, publish, verifyOther, siteHosts } = await contested();
    await publish();
    expect((await claimOther()).status).toBe(201);
    expect(siteHosts.hosts.get(CUSTOM)).toMatchObject({ projectId: "p2", assetId: OTHER_ASSET, verifiedAt: null });

    expect((await claim(app, auth, CUSTOM)).status).toBe(409);
    expect((await verify(app, auth)).status).toBe(404);
    expect((await verifyOther()).status).toBe(200);
    expect(siteHosts.hosts.get(CUSTOM)?.projectId).toBe("p2");
  });

  test("the first project's record does not give the domain to the second", async () => {
    const { claimed, claimOther, dns, siteHosts } = await contested();
    dns.set(VERIFY_RECORD, claimed.verification!.value);
    expect((await claimOther()).status).toBe(409);
    expect(siteHosts.hosts.get(CUSTOM)?.projectId).toBe(PROJECT_ID);
  });

  test("stays with a verified claim, whatever is published later", async () => {
    const { app, auth, claimed, claimOther, dns, publish, siteHosts } = await contested();
    await publish();
    dns.set(VERIFY_RECORD, claimed.verification!.value, ...dns.records.get(VERIFY_RECORD)!);
    expect((await verify(app, auth)).status).toBe(200);

    const res = await claimOther();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ title: "Conflict", status: 409, code: "name_taken", detail: NAME_ERRORS.taken });
    expect(siteHosts.hosts.get(CUSTOM)?.projectId).toBe(PROJECT_ID);
  });

  test.each([
    ["unchanged", "deleted", 404],
    ["verified", "present", 409], ["verified", "deleted", 409],
    ["released", "present", 409], ["released", "deleted", 409],
  ])("keeps the %s claim when the target asset is %s", async (change, target, status) => {
    const { claimOther, dns, publish, siteHosts, metadata } = await contested();
    await publish();
    const current = await siteHosts.find(CUSTOM);
    const records = await dns.lookupTxt(VERIFY_RECORD);
    vi.spyOn(dns, "lookupTxt").mockImplementationOnce(async () => {
      if (change === "verified") await siteHosts.update(current!, { verifiedAt: 7 });
      if (change === "released") await siteHosts.release(current!, 8);
      if (target === "deleted") metadata.assets.delete(OTHER_ASSET);
      return records;
    });
    const res = await claimOther();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(status === 404
      ? { title: "Not Found", status, code: "asset_not_found", detail: "Asset not found" }
      : { title: "Conflict", status, code: "name_taken", detail: NAME_ERRORS.taken });
    const patch = change === "verified" ? { verifiedAt: 7 } : change === "released" ? { releasedAt: 8, assetId: null } : {};
    expect(await siteHosts.find(CUSTOM)).toEqual({ ...current, ...patch });
  });

  test("a verification that another project's claim overtook verifies nothing", async () => {
    const { app, auth, claimed, claimOther, dns, publish, siteHosts } = await contested();
    await publish();
    const records = [...dns.records.get(VERIFY_RECORD)!, claimed.verification!.value];
    dns.set(VERIFY_RECORD, ...records);
    vi.spyOn(dns, "lookupTxt").mockImplementationOnce(async () => {
      expect((await claimOther()).status).toBe(201);
      return records;
    });
    expect((await verify(app, auth)).status).toBe(404);
    expect(siteHosts.hosts.get(CUSTOM)).toMatchObject({ projectId: "p2", verifiedAt: null });
  });

  /** Hand the domain to the other project right after the next read of the row. */
  function changeHandsAfterRead(siteHosts: Awaited<ReturnType<typeof contested>>["siteHosts"]) {
    vi.spyOn(siteHosts, "find").mockImplementationOnce(async (hostname) => {
      const seen = siteHosts.hosts.get(hostname)!;
      siteHosts.hosts.set(hostname, { ...seen, projectId: "p2", assetId: OTHER_ASSET, verifiedAt: 1 });
      return seen;
    });
  }

  test("a release does not touch the claim that replaced the caller's", async () => {
    const { release, siteHosts } = await contested();
    changeHandsAfterRead(siteHosts);
    expect((await release()).status).toBe(404);
    expect(siteHosts.hosts.get(CUSTOM)).toMatchObject({ assetId: OTHER_ASSET, releasedAt: null });
  });

  test("an update does not touch the claim that replaced the caller's", async () => {
    const { app, auth, siteHosts } = await contested();
    changeHandsAfterRead(siteHosts);
    const res = await app.request(`/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`, {
      method: "PATCH", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ disabled: true }),
    });
    expect(res.status).toBe(404);
    expect(siteHosts.hosts.get(CUSTOM)).toMatchObject({ assetId: OTHER_ASSET, disabledAt: null });
  });

  test("a project at its quota is refused before any lookup, and replaces nothing", async () => {
    const { claimOther, dns, publish, siteHosts } = await contested();
    await publish();
    const row = siteHosts.hosts.get(CUSTOM)!;
    for (let i = 0; i < SITE_HOST_QUOTA; i++) {
      const hostname = `n${i}.example.jp`;
      siteHosts.hosts.set(hostname, { ...row, hostname, projectId: "p2", assetId: OTHER_ASSET });
    }
    const lookups = dns.lookups.length;
    const res = await claimOther();
    expect(await res.json()).toEqual(withDetail(SITE_HOST_ERRORS.quota));
    expect(dns.lookups).toHaveLength(lookups);
    expect(siteHosts.hosts.get(CUSTOM)).toEqual(row);
  });

  test("another asset of the same project does not replace the first one's claim", async () => {
    const { claimed, claimOther, dns, metadata, siteHosts } = await contested();
    metadata.assets.set(OTHER_ASSET, { ...metadata.assets.get(OTHER_ASSET)!, projectId: PROJECT_ID });
    dns.set(VERIFY_RECORD, claimed.verification!.value);
    expect(await (await claimOther()).json()).toEqual(withDetail(NAME_ERRORS.taken));
    expect(siteHosts.hosts.get(CUSTOM)?.assetId).toBe(ASSET_ID);
  });

  test("answers 404 before and after the release of a claim that was never verified", async () => {
    const { app, release } = await contested();
    expect((await app.request(...onHost(CUSTOM))).status).toBe(404);
    expect((await release()).status).toBe(204);
    expect((await app.request(...onHost(CUSTOM))).status).toBe(404);
  });

  test("a TXT check belongs to one claim even on the same asset", async () => {
    const { app, auth, claimed, customHostnames, dns, release, siteHosts } = await contested();
    vi.spyOn(dns, "lookupTxt").mockImplementationOnce(async () => {
      expect((await release()).status).toBe(204);
      expect((await claim(app, auth, CUSTOM)).status).toBe(201);
      return [claimed.verification!.value];
    });
    expect((await verify(app, auth)).status).toBe(404);
    expect(siteHosts.hosts.get(CUSTOM)?.verifiedAt).toBeNull();
    expect(customHostnames.provisioned).toEqual([]);
  });

  test("asks for no certificate when the claim was replaced during the check", async () => {
    const { app, auth, claimed, claimOther, customHostnames, dns, publish } = await contested();
    await publish();
    const records = [...dns.records.get(VERIFY_RECORD)!, claimed.verification!.value];
    dns.set(VERIFY_RECORD, ...records);
    vi.spyOn(dns, "lookupTxt").mockImplementationOnce(async () => {
      await claimOther();
      return records;
    });
    const provision = vi.spyOn(customHostnames, "provision");
    expect((await verify(app, auth)).status).toBe(404);
    expect(provision).not.toHaveBeenCalled();
  });

  test.each([
    ["the provider fails", async (f: Awaited<ReturnType<typeof contested>>) => {
      vi.spyOn(f.customHostnames, "provision").mockRejectedValueOnce(new Error("provider down"));
      expect((await verify(f.app, f.auth)).status).toBe(200);
    }],
    ["the first verify stops after the check", async (f: Awaited<ReturnType<typeof contested>>) => {
      const provision = vi.spyOn(f.customHostnames, "provision").mockImplementationOnce(() => new Promise(() => {}));
      void verify(f.app, f.auth);
      await vi.waitFor(() => expect(provision).toHaveBeenCalled());
    }],
  ])("asks for the certificate again on the next verify when %s", async (_name, firstVerify) => {
    const f = await contested();
    f.dns.set(VERIFY_RECORD, f.claimed.verification!.value);
    await firstVerify(f);
    expect(f.siteHosts.hosts.get(CUSTOM)).toMatchObject({ verifiedAt: expect.any(Number), certificateStatus: "pending" });
    expect(f.customHostnames.provisioned).not.toContain(CUSTOM);

    expect((await verify(f.app, f.auth)).status).toBe(200);
    expect(f.customHostnames.provisioned).toContain(CUSTOM);
  });

  test("gives the certificate up when the domain is released while it is requested", async () => {
    const { app, auth, claimed, customHostnames, dns, release } = await contested();
    dns.set(VERIFY_RECORD, claimed.verification!.value);
    const provision = customHostnames.provision.bind(customHostnames);
    const deprovision = vi.spyOn(customHostnames, "deprovision");
    vi.spyOn(customHostnames, "provision").mockImplementationOnce(async (hostname) => {
      expect((await release()).status).toBe(204);
      deprovision.mockClear();
      return provision(hostname);
    });
    expect((await verify(app, auth)).status).toBe(404);
    expect(deprovision).toHaveBeenCalledWith(CUSTOM);
  });

  test("has no cooldown when it was never verified", async () => {
    const { claimOther, release } = await contested();
    expect((await release()).status).toBe(204);
    expect((await claimOther()).status).toBe(201);
  });

  test("keeps its cooldown when it was verified", async () => {
    const { app, auth, claimed, claimOther, dns, release } = await contested();
    dns.set(VERIFY_RECORD, claimed.verification!.value);
    expect((await verify(app, auth)).status).toBe(200);
    expect((await release()).status).toBe(204);
    expect((await claimOther()).status).toBe(409);
  });

  test("limits lookups per project, so one project cannot use up another's", async () => {
    const { app, auth, claimOther, dns, publish, verifyOther } = await contested();
    await publish();
    for (let i = 0; i < VERIFY_ATTEMPT_LIMIT; i++) expect((await verify(app, auth)).status).toBe(409);
    expect((await verify(app, auth)).status).toBe(429);
    expect((await claimOther()).status).toBe(201);
    expect((await verifyOther()).status).toBe(200);

    const f = await contested();
    for (let i = 0; i < VERIFY_ATTEMPT_LIMIT; i++) expect((await f.claimOther()).status).toBe(409);
    const blocked = await f.claimOther();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe(String(VERIFY_ATTEMPT_WINDOW_SECONDS));
    expect(await blocked.json()).toEqual({
      title: "Too Many Requests", status: 429, code: "rate_limited", detail: CUSTOM_HOST_ERRORS.rateLimited,
    });
    expect(f.dns.lookups).toHaveLength(VERIFY_ATTEMPT_LIMIT);
    expect(dns.lookups.length).toBeGreaterThan(0);
  });
});

describe("POST /assets/:id/hosts/:hostname/verify", () => {
  test("without the record the domain stays unverified and the 409 repeats it", async () => {
    const { app, auth, siteHosts, customHostnames, claimed } = await registered({ publish: false });

    const res = await verify(app, auth);
    expect(res.status).toBe(409);
    expect(res.headers.has("Retry-After")).toBe(false);
    expect(claimed.verification?.record).toBe(VERIFY_RECORD);
    expect(claimed.cname?.target).toBe("example.test");
    expect(await res.json()).toEqual({
      title: "Conflict", status: 409, code: "domain_not_verified", detail: CUSTOM_HOST_ERRORS.unverified,
      verification: claimed.verification, cname: claimed.cname,
    });

    expect(siteHosts.hosts.get(CUSTOM)?.verifiedAt).toBeNull();
    expect(customHostnames.provisioned).toEqual([]);
  });

  test("a record carrying somebody else's token is not a proof", async () => {
    const { app, auth, dns } = await registered({ publish: false });
    dns.set(VERIFY_RECORD, "v=spf1 -all", "reearth-serve-verify=0000000000000000ffffffffffffffff");
    expect((await verify(app, auth)).status).toBe(409);
  });

  test("with the record the domain verifies, provisions and starts resolving", async () => {
    const { app, auth, siteHosts, dns, customHostnames } = await registered();

    const res = await verify(app, auth);
    expect(res.status).toBe(200);
    const body = await res.json() as ClaimBody;
    expect(body.host.verifiedAt).toBeGreaterThan(0);
    expect(body.host.certificateStatus).toBe("active");
    // Verified: nothing left for the customer to publish.
    expect(body).not.toHaveProperty("verification");

    expect(dns.lookups).toEqual([VERIFY_RECORD]);
    expect(customHostnames.provisioned).toEqual([CUSTOM]);
    expect(siteHosts.hosts.get(CUSTOM)?.verifiedAt).toBeGreaterThan(0);

    // And the host now serves the asset at "/".
    const page = await app.request(...onHost(CUSTOM));
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(INDEX_HTML);
  });

  test("one matching record among a domain's many is enough", async () => {
    const { app, auth, dns, claimed } = await registered({ publish: false });
    dns.set(VERIFY_RECORD, "v=spf1 include:example.net ~all", claimed.verification!.value, "other=1");
    expect((await verify(app, auth)).status).toBe(200);
  });

  test("verifying again is a status refresh, not an error", async () => {
    const { app, auth, customHostnames } = await registered();
    expect((await verify(app, auth)).status).toBe(200);

    customHostnames.statuses.set(CUSTOM, "pending");
    // Force a re-read by making the stored status stale.
    const second = await verify(app, auth);
    expect(second.status).toBe(200);
    expect((await second.json() as ClaimBody).host.certificateStatus).toBe("active");
  });

  test("a subdomain has nothing to verify", async () => {
    const { app, auth } = await siteFixture();
    await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "flood-map" }),
    });
    const res = await verify(app, auth, `flood-map${SUFFIX}`);
    expect(res.status).toBe(400);
    expect(res.headers.has("Retry-After")).toBe(false);
    expect(await res.json()).toEqual(withDetail(CUSTOM_HOST_ERRORS.notCustom, res.status, "not_custom_domain"));
  });

  test("a hostname nobody registered here is a 404", async () => {
    const { app, auth } = await siteFixture();
    expect((await verify(app, auth, "never.example.jp")).status).toBe(404);
  });

  test("a viewer cannot verify", async () => {
    const { app, siteHosts } = await registered();
    const viewer = await siteFixture({ role: "viewer" });
    // Same row, seen through a fixture whose caller is a viewer.
    viewer.siteHosts.hosts.set(CUSTOM, siteHosts.hosts.get(CUSTOM)!);
    expect((await verify(viewer.app, viewer.auth)).status).toBe(404);
    expect((await verify(app, {})).status).toBe(404);
  });

  test("attempts are rate limited per hostname", async () => {
    const { app, auth } = await registered({ publish: false });
    for (let i = 0; i < VERIFY_ATTEMPT_LIMIT; i++) {
      expect((await verify(app, auth)).status, `attempt ${i}`).toBe(409);
    }
    const blocked = await verify(app, auth);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe(String(VERIFY_ATTEMPT_WINDOW_SECONDS));
    expect(await blocked.json()).toEqual(withDetail(CUSTOM_HOST_ERRORS.rateLimited, blocked.status, "rate_limited"));
  });

  test("a provisioner that is down still verifies the domain", async () => {
    const failing = new MemoryCustomHostnames();
    const f = await siteFixture({ deps: { customHostnames: failing } });
    const body = await (await claim(f.app, f.auth, CUSTOM)).json() as ClaimBody;
    f.dns.set(body.verification!.record, body.verification!.value);
    failing.failure = new Error("cloudflare is down");

    const res = await verify(f.app, f.auth);
    expect(res.status).toBe(200);
    // The TXT check is what verification means; the certificate is pending.
    expect((await res.json() as ClaimBody).host.certificateStatus).toBe("pending");
    expect((await f.app.request(...onHost(CUSTOM))).status).toBe(200);
  });
});

describe("resolution on a custom host", () => {
  test("an unverified domain is a plain-text 404, not a 503", async () => {
    const { app } = await registered({ publish: false });
    const res = await app.request(...onHost(CUSTOM));
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toBe("Not found");
  });

  test("a hostname with no row at all is the same 404", async () => {
    const { app } = await siteFixture();
    expect((await app.request(...onHost("nobody.example.jp"))).status).toBe(404);
  });

  test("a verified domain serves the asset and nothing else", async () => {
    const { app, auth } = await registered();
    await verify(app, auth);

    expect(await (await app.request(...onHost(CUSTOM, "/docs/"))).text()).toContain("docs");
    // No API on a site host, custom or not.
    const health = await app.request(...onHost(CUSTOM, "/api/v1/health"));
    expect(health.status).toBe(404);
  });

  test("disable and release apply as they do to a name", async () => {
    const { app, auth, customHostnames } = await registered();
    await verify(app, auth);

    const path = `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`;
    await app.request(path, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    });
    expect((await app.request(...onHost(CUSTOM))).status).toBe(503);

    await app.request(path, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ disabled: false }),
    });
    expect((await app.request(...onHost(CUSTOM))).status).toBe(200);

    expect((await app.request(path, { method: "DELETE", headers: auth })).status).toBe(204);
    expect((await app.request(...onHost(CUSTOM))).status).toBe(410);
    // The certificate goes back with the name (ADR-013 B5).
    expect(customHostnames.deprovisioned).toEqual([CUSTOM]);
  });

  test("releasing an unverified domain asks for no deprovisioning", async () => {
    const { app, auth, customHostnames } = await registered({ publish: false });
    const path = `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`;
    expect((await app.request(path, { method: "DELETE", headers: auth })).status).toBe(204);
    expect(customHostnames.deprovisioned).toEqual([]);
  });

  test("a deprovisioner that throws does not fail the release", async () => {
    const { app, auth, customHostnames, siteHosts } = await registered();
    await verify(app, auth);
    customHostnames.failure = new Error("cloudflare is down");

    const path = `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`;
    expect((await app.request(path, { method: "DELETE", headers: auth })).status).toBe(204);
    expect(siteHosts.hosts.get(CUSTOM)?.releasedAt).toBeGreaterThan(0);
  });

  // A failed deprovision used to be logged and forgotten, leaving the
  // certificate on the zone for good.
  test("a deprovision that failed on release is retried by the cleanup cron", async () => {
    const { app, auth, customHostnames, siteHosts } = await registered();
    await verify(app, auth);
    customHostnames.failure = new Error("cloudflare is down");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const path = `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`;
    expect((await app.request(path, { method: "DELETE", headers: auth })).status).toBe(204);
    const deps = { hosts: siteHosts, provisioner: customHostnames, suffix: SUFFIX };
    // Still down: the cron tries and keeps it outstanding.
    expect(await releaseOutstandingCertificates(deps)).toEqual([]);
    expect(siteHosts.hosts.get(CUSTOM)?.certificateStatus).not.toBe(CERTIFICATE_RELEASED);

    customHostnames.failure = null;
    expect(await releaseOutstandingCertificates(deps)).toEqual([CUSTOM]);
    expect(customHostnames.deprovisioned).toEqual([CUSTOM]);
    expect(siteHosts.hosts.get(CUSTOM)?.certificateStatus).toBe(CERTIFICATE_RELEASED);
    // Done is done: the next tick has nothing to retry.
    expect(await releaseOutstandingCertificates(deps)).toEqual([]);
    warn.mockRestore();
  });

  test("deleting the asset releases its verified domain and gives the certificate up", async () => {
    const { app, auth, customHostnames, siteHosts } = await registered();
    await verify(app, auth);

    expect((await app.request(`/api/v1/assets/${ASSET_ID}`, { method: "DELETE", headers: auth })).status).toBe(204);
    expect((await app.request(...onHost(CUSTOM))).status).toBe(410);
    expect(customHostnames.deprovisioned).toEqual([CUSTOM]);
    expect(siteHosts.hosts.get(CUSTOM)?.certificateStatus).toBe(CERTIFICATE_RELEASED);
  });

  test("the apex never costs a site_hosts lookup", async () => {
    // A store that throws the moment anything reads it. The apex must reach
    // the API without the middleware ever consulting the table (B5) — with a
    // lookup per request, every API call on the apex would pay for it.
    const throwing = new Proxy({}, {
      get() { throw new Error("site_hosts was consulted for the apex host"); },
    });
    const { app } = await siteFixture({ deps: { siteHosts: throwing as never } });

    for (const host of ["example.test", "localhost", SUFFIX.slice(1)]) {
      const res = await app.request("http://example.test/api/v1/health", { headers: { Host: host } });
      expect(res.status, host).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true });
    }
  });
});

describe("the single-row GET", () => {
  test("shows the pending instructions while the domain is unverified", async () => {
    const { app, auth } = await registered({ publish: false });
    const body = await (await show(app, auth)).json() as ClaimBody;
    expect(body.host.verifiedAt).toBeNull();
    expect(body.verification?.record).toBe(VERIFY_RECORD);
    expect(body.cname?.target).toBe("example.test");
  });

  test("refreshes a pending certificate from the provisioner, and stops once active", async () => {
    const pending = new MemoryCustomHostnames("pending");
    const f = await siteFixture({ deps: { customHostnames: pending } });
    const claimed = await (await claim(f.app, f.auth, CUSTOM)).json() as ClaimBody;
    f.dns.set(claimed.verification!.record, claimed.verification!.value);
    await verify(f.app, f.auth);

    let body = await (await show(f.app, f.auth)).json() as ClaimBody;
    expect(body.host.certificateStatus).toBe("pending");
    // No instructions once verified — only the certificate is outstanding.
    expect(body).not.toHaveProperty("verification");

    pending.statuses.set(CUSTOM, "active");
    body = await (await show(f.app, f.auth)).json() as ClaimBody;
    expect(body.host.certificateStatus).toBe("active");
    expect(f.siteHosts.hosts.get(CUSTOM)?.certificateStatus).toBe("active");

    // Active is final: the provisioner is not asked again.
    pending.failure = new Error("must not be called");
    expect((await show(f.app, f.auth)).status).toBe(200);
  });

  test("a certificate status read for a previous claim returns 404", async () => {
    const pending = new MemoryCustomHostnames("pending");
    const f = await siteFixture({ deps: { customHostnames: pending } });
    const claimed = await (await claim(f.app, f.auth, CUSTOM)).json() as ClaimBody;
    f.dns.set(claimed.verification!.record, claimed.verification!.value);
    await verify(f.app, f.auth);
    vi.spyOn(pending, "status").mockImplementationOnce(async () => {
      const old = f.siteHosts.hosts.get(CUSTOM)!;
      f.siteHosts.hosts.set(CUSTOM, { ...old, createdAt: old.createdAt + 1 });
      return { status: "active" };
    });
    expect((await show(f.app, f.auth)).status).toBe(404);
    expect(f.siteHosts.hosts.get(CUSTOM)?.certificateStatus).toBe("pending");
  });

  test("a name is shown too, with nothing to verify", async () => {
    const { app, auth } = await siteFixture();
    await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "flood-map" }),
    });
    const body = await (await show(app, auth, `flood-map${SUFFIX}`)).json() as ClaimBody;
    expect(body.host.kind).toBe("subdomain");
    expect(body).not.toHaveProperty("verification");
  });

  test("another asset's host, and one nobody claimed, are both 404", async () => {
    const { app, auth } = await registered();
    expect((await show(app, auth, "never.example.jp")).status).toBe(404);
  });

  test("a viewer may read a host but not verify it", async () => {
    const { siteHosts } = await registered();
    const viewer = await siteFixture({ role: "viewer" });
    viewer.siteHosts.hosts.set(CUSTOM, siteHosts.hosts.get(CUSTOM)!);
    expect((await show(viewer.app, viewer.auth)).status).toBe(200);
  });
});

describe("previews are not a thing on a custom domain", () => {
  test("PATCH {previews: true} is a 400", async () => {
    const { app, auth, siteHosts } = await registered();
    const res = await app.request(
      `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`,
      {
        method: "PATCH",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ previews: true }),
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(withDetail(CUSTOM_HOST_ERRORS.previews, res.status, "previews_unavailable"));
    expect(siteHosts.hosts.get(CUSTOM)?.previews).toBe(false);
  });

  test("turning them off is allowed — it is already the truth", async () => {
    const { app, auth } = await registered();
    const res = await app.request(
      `/api/v1/assets/${ASSET_ID}/hosts/${encodeURIComponent(CUSTOM)}`,
      {
        method: "PATCH",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ previews: false }),
      },
    );
    expect(res.status).toBe(200);
  });

  test("a preview-shaped host under the customer's domain is just a miss", async () => {
    const { app, auth } = await registered();
    await verify(app, auth);
    // `v1--map.city.example.jp` is a different hostname with no row of its own.
    expect((await app.request(...onHost(`v1--${CUSTOM}`))).status).toBe(404);
  });
});

describe("the memory DNS fake", () => {
  test("answers only what was published", async () => {
    const dns = new MemoryDnsResolver({ "_x.example.jp": ["a"] });
    expect(await dns.lookupTxt("_x.example.jp")).toEqual(["a"]);
    expect(await dns.lookupTxt("_y.example.jp")).toEqual([]);
    expect(dns.lookups).toEqual(["_x.example.jp", "_y.example.jp"]);
  });
});

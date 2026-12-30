// `SqlSiteHostStore` against a real SQLite engine, so the SQL the Worker sends
// to D1 is the SQL a test executes (ADR-012 §3, ADR-013 B2).
import { describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../memory/sqlite-node";
import { SqlSiteHostStore } from "./site-hosts";
import { EventRecorder } from "./events";
import { claimSiteHost } from "../../core/site/usecase";
import { verificationRecordValue, verificationToken } from "../../core/site/custom";
import { SITE_HOST_QUOTA, type SiteHost } from "../../core/site/repository";

const SUFFIX = ".serve.example.test";

const ASSET_IDS = ["3f9a1c2b4d5e6f70", "fedcba9876543210"];

/** A store over a database holding the assets the rows below point at. */
function store(): SqlSiteHostStore {
  return storeWith(ASSET_IDS);
}

function storeWith(assetIds: string[], sql = createSqliteClient()): SqlSiteHostStore {
  // node:sqlite is synchronous underneath: the row is written before
  // `execute` returns its promise, so the store can be handed back as is.
  for (const id of assetIds) {
    void sql.execute(
      "INSERT INTO assets (id, filename, content_type, size, created_at, expires_at, project_id) VALUES (?1, 'site.zip', 'application/zip', 1, 0, 0, ?2)",
      [id, id === ASSET_IDS[0] ? "p1" : "p2"],
    );
  }
  return new SqlSiteHostStore(sql);
}

function host(over: Partial<SiteHost> = {}): SiteHost {
  return {
    hostname: `flood-map${SUFFIX}`,
    assetId: "3f9a1c2b4d5e6f70",
    projectId: "p1",
    kind: "subdomain",
    verifiedAt: null,
    disabledAt: null,
    previews: false,
    previewsOriginal: false,
    releasedAt: null,
    createdAt: 1000,
    createdBy: "u1",
    verificationToken: null,
    certificateStatus: null,
    ...over,
  };
}

describe("site claims", () => {
  const asset = {
    id: ASSET_IDS[1], projectId: "p2", type: "archive" as const, filename: "site.zip",
    contentType: "application/zip", size: 1, createdAt: 0, expiresAt: 0,
  };

  test("the last slot goes to one claim and records one event", async () => {
    const db = createSqliteClient();
    const seed = storeWith(ASSET_IDS, db);
    await seed.insert(host());
    await seed.insert(host({ hostname: "past", assetId: asset.id, projectId: asset.projectId }));
    await seed.release("past", asset.id, 5);
    for (let i = 1; i < SITE_HOST_QUOTA; i++) {
      await seed.insert(host({ hostname: `site-${i}${SUFFIX}`, assetId: asset.id, projectId: asset.projectId }));
    }
    const hosts = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    const results = await Promise.all(["harbor", "inlet"].map((hostname) =>
      claimSiteHost({ hosts, suffix: SUFFIX }, { asset, hostname, userId: "u2" })));
    expect(results.map((r) => r.ok || r.code)).toEqual([true, "limit_reached"]);
    expect(await hosts.countActiveByProject("p2")).toBe(20);
    expect((await db.execute("SELECT type FROM events")).rows).toEqual([{ type: "site_host.claimed" }]);
  });

  test.each([
    ["harbor", 0, "name_taken"],
    ["harbor", 19, "name_taken"],
    ["inlet", 19, "asset_not_found"],
  ])("refuses harbor after %s joins %i names and the target asset is deleted", async (name, count, code) => {
    const db = createSqliteClient();
    const seed = storeWith([...ASSET_IDS, "other"], db);
    const add = (label: string) => seed.insert(host({ hostname: label + SUFFIX, assetId: "other", projectId: "p2" }));
    for (let i = 0; i < count; i++) await add(`site-${i}`);
    const hosts = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    vi.spyOn(hosts, "find").mockImplementationOnce(async () => {
      expect(await add(name)).toBe("claimed");
      await db.execute("DELETE FROM assets WHERE id = ?1", [asset.id]);
      return null;
    });
    const result = await claimSiteHost({ hosts, suffix: SUFFIX }, { asset, hostname: "harbor", userId: "u2" });
    expect(result).toMatchObject({ ok: false, code });
    expect((await db.execute("SELECT type FROM events")).rows).toEqual([]);
  });

  test.each([
    ["unchanged", "deleted", "asset_not_found"],
    ["verified", "present", "name_taken"], ["verified", "deleted", "name_taken"],
    ["released", "present", "name_taken"], ["released", "deleted", "name_taken"],
  ])("keeps the %s claim when the target asset is %s", async (change, target, code) => {
    const db = createSqliteClient();
    const seed = storeWith(ASSET_IDS, db);
    const hostname = "maps.example.com";
    const current = host({ hostname, kind: "custom" });
    await seed.insert(current);
    const hosts = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    const dns = { async lookupTxt() {
      if (change === "verified") await seed.update(hostname, ASSET_IDS[0], { verifiedAt: 7 });
      if (change === "released") await seed.release(hostname, ASSET_IDS[0], 8);
      if (target === "deleted") await db.execute("DELETE FROM assets WHERE id = ?1", [asset.id]);
      return [verificationRecordValue(await verificationToken("p2", hostname))];
    } };
    const result = await claimSiteHost({ hosts, suffix: SUFFIX, dns }, { asset, hostname, kind: "custom", userId: "u2" });
    expect(result).toMatchObject({ ok: false, code });
    const patch = change === "verified" ? { verifiedAt: 7 } : change === "released" ? { releasedAt: 8, assetId: null } : {};
    expect(await hosts.find(hostname)).toEqual({ ...current, ...patch });
    expect((await db.execute("SELECT type FROM events")).rows).toEqual([]);
  });
});

describe("SqlSiteHostStore", () => {
  test("insert and find round-trip every column", async () => {
    const s = store();
    expect(await s.insert(host())).toBe("claimed");
    expect(await s.find(`flood-map${SUFFIX}`)).toEqual(host());
    expect(await s.find(`nothing${SUFFIX}`)).toBeNull();
  });

  test("previews survives the 0/1 column round-trip", async () => {
    const s = store();
    await s.insert(host({ previews: true }));
    expect((await s.find(`flood-map${SUFFIX}`))?.previews).toBe(true);
  });

  test("update writes only the fields it was given (ADR-013 B3/B4)", async () => {
    const s = store();
    const hostname = `flood-map${SUFFIX}`;
    await s.insert(host());

    await s.update(hostname, "3f9a1c2b4d5e6f70", { disabledAt: 4000 });
    expect(await s.find(hostname)).toEqual(host({ disabledAt: 4000 }));

    // previews alone leaves disabled_at where it was, and the other way round.
    await s.update(hostname, "3f9a1c2b4d5e6f70", { previews: true });
    expect(await s.find(hostname)).toEqual(host({ disabledAt: 4000, previews: true, previewsOriginal: true }));

    await s.update(hostname, "3f9a1c2b4d5e6f70", { disabledAt: null });
    expect(await s.find(hostname)).toEqual(host({ disabledAt: null, previews: true, previewsOriginal: true }));

    // An empty patch issues no statement at all.
    await s.update(hostname, "3f9a1c2b4d5e6f70", {});
    expect(await s.find(hostname)).toEqual(host({ previews: true, previewsOriginal: true }));
  });

  test("the B5 verification columns round-trip and patch independently", async () => {
    const s = store();
    const custom = {
      hostname: "map.city.example.jp",
      kind: "custom" as const,
      verificationToken: "0123456789abcdef0123456789abcdef",
    };
    await s.insert(host(custom));
    expect(await s.find("map.city.example.jp")).toEqual(host(custom));

    // Verification writes both columns at once…
    await s.update("map.city.example.jp", "3f9a1c2b4d5e6f70", { verifiedAt: 7000, certificateStatus: "pending" });
    expect(await s.find("map.city.example.jp")).toEqual(
      host({ ...custom, verifiedAt: 7000, certificateStatus: "pending" }),
    );

    // …and the single-row GET refreshes only the certificate afterwards.
    await s.update("map.city.example.jp", "3f9a1c2b4d5e6f70", { certificateStatus: "active" });
    expect(await s.find("map.city.example.jp")).toEqual(
      host({ ...custom, verifiedAt: 7000, certificateStatus: "active" }),
    );

    // A subdomain keeps both columns null through a B3/B4 patch.
    await s.insert(host());
    await s.update(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", { previews: true });
    const row = await s.find(`flood-map${SUFFIX}`);
    expect(row?.verificationToken).toBeNull();
    expect(row?.certificateStatus).toBeNull();
  });

  test("update never revives a released row", async () => {
    const s = store();
    const hostname = `flood-map${SUFFIX}`;
    await s.insert(host({ disabledAt: 4000 }));
    await s.release(hostname, "3f9a1c2b4d5e6f70", 9000);

    await s.update(hostname, "3f9a1c2b4d5e6f70", { disabledAt: null, previews: true });
    const row = await s.find(hostname);
    expect(row?.releasedAt).toBe(9000);
    expect(row?.disabledAt).toBe(4000);
    expect(row?.previews).toBe(false);
  });

  test("the primary key rejects a second claim on the same hostname", async () => {
    const s = store();
    expect(await s.insert(host())).toBe("claimed");
    expect(await s.insert(host({ assetId: "fedcba9876543210", projectId: "p2" }))).toBe("name_taken");
    // The first row is untouched — a lost race must not overwrite.
    expect((await s.find(`flood-map${SUFFIX}`))?.projectId).toBe("p1");
  });

  test("a released row still holds the name against a new claim", async () => {
    const s = store();
    await s.insert(host());
    await s.release(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", 9000);
    expect(await s.insert(host({ createdAt: 9500 }))).toBe("name_taken");
  });

  test("listByAsset and listByProject skip released rows, oldest first", async () => {
    const s = store();
    await s.insert(host({ hostname: `a${SUFFIX}`, createdAt: 2000 }));
    await s.insert(host({ hostname: `b${SUFFIX}`, createdAt: 1000 }));
    await s.insert(host({ hostname: `c${SUFFIX}`, createdAt: 3000 }));
    await s.insert(host({ hostname: `d${SUFFIX}`, assetId: "fedcba9876543210", projectId: "p2" }));

    expect((await s.listByAsset("3f9a1c2b4d5e6f70")).map((h) => h.hostname)).toEqual([
      `b${SUFFIX}`, `a${SUFFIX}`, `c${SUFFIX}`,
    ]);
    expect((await s.listByProject("p1")).length).toBe(3);
    expect((await s.listByProject("p2")).map((h) => h.hostname)).toEqual([`d${SUFFIX}`]);

    await s.release(`a${SUFFIX}`, "3f9a1c2b4d5e6f70", 5000);
    expect((await s.listByAsset("3f9a1c2b4d5e6f70")).map((h) => h.hostname)).toEqual([
      `b${SUFFIX}`, `c${SUFFIX}`,
    ]);
    expect(await s.countActiveByProject("p1")).toBe(2);
  });

  test("release sets released_at and nulls asset_id", async () => {
    const s = store();
    await s.insert(host());
    await s.release(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", 9000);
    const row = await s.find(`flood-map${SUFFIX}`);
    expect(row).toMatchObject({ releasedAt: 9000, assetId: null, projectId: "p1" });
  });

  test("release does not restart the cooldown of an already-released row", async () => {
    const s = store();
    await s.insert(host());
    await s.release(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", 9000);
    await s.release(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", 20000);
    expect((await s.find(`flood-map${SUFFIX}`))?.releasedAt).toBe(9000);
  });

  // compliance#258 REL-11 follow-up: a claim racing the asset's delete.
  test("insert refuses a row whose asset no longer exists", async () => {
    const s = storeWith([]);
    expect(await s.insert(host())).toBe("asset_not_found");
    expect(await s.find(`flood-map${SUFFIX}`)).toBeNull();
  });

  test("released verified custom domains stay listed until their certificate is marked released", async () => {
    const s = store();
    const custom = (name: string, over: Partial<SiteHost> = {}) =>
      host({ hostname: name, kind: "custom", verifiedAt: 500, certificateStatus: "active", ...over });
    await s.insert(custom("b.example.com"));
    await s.insert(custom("a.example.com"));
    await s.insert(custom("unverified.example.com", { verifiedAt: null, certificateStatus: null }));
    await s.insert(custom("live.example.com"));
    await s.insert(host({ hostname: `sub${SUFFIX}` }));
    await s.release("b.example.com", "3f9a1c2b4d5e6f70", 2000);
    await s.release("a.example.com", "3f9a1c2b4d5e6f70", 1000);
    await s.release("unverified.example.com", "3f9a1c2b4d5e6f70", 1000);
    await s.release(`sub${SUFFIX}`, "3f9a1c2b4d5e6f70", 1000);

    expect((await s.listCertificatesToRelease(10)).map((h) => h.hostname)).toEqual(["a.example.com", "b.example.com"]);
    expect((await s.listCertificatesToRelease(1)).map((h) => h.hostname)).toEqual(["a.example.com"]);

    await s.markCertificateReleased("a.example.com");
    // An active row is never marked: the guard is released_at IS NOT NULL.
    await s.markCertificateReleased("live.example.com");
    expect((await s.listCertificatesToRelease(10)).map((h) => h.hostname)).toEqual(["b.example.com"]);
    expect((await s.find("live.example.com"))?.certificateStatus).toBe("active");
  });

  test("purgeReleasedBefore takes only rows past the cutoff, bounded by limit", async () => {
    const s = store();
    await s.insert(host({ hostname: `old${SUFFIX}` }));
    await s.insert(host({ hostname: `older${SUFFIX}` }));
    await s.insert(host({ hostname: `fresh${SUFFIX}` }));
    await s.insert(host({ hostname: `active${SUFFIX}` }));
    await s.release(`old${SUFFIX}`, "3f9a1c2b4d5e6f70", 2000);
    await s.release(`older${SUFFIX}`, "3f9a1c2b4d5e6f70", 1000);
    await s.release(`fresh${SUFFIX}`, "3f9a1c2b4d5e6f70", 9000);

    expect(await s.purgeReleasedBefore(5000, 1)).toEqual([`older${SUFFIX}`]);
    expect(await s.purgeReleasedBefore(5000, 10)).toEqual([`old${SUFFIX}`]);
    expect(await s.purgeReleasedBefore(5000, 10)).toEqual([]);
    // The fresh release and the active row are still there.
    expect(await s.find(`fresh${SUFFIX}`)).not.toBeNull();
    expect(await s.find(`active${SUFFIX}`)).not.toBeNull();
  });

  test.each(["active", "released"])("a name purged after reading its %s row records only the new claim", async (state) => {
    const db = createSqliteClient();
    const seed = storeWith(ASSET_IDS, db);
    const held = host({ kind: "custom", hostname: "maps.example.com" });
    await seed.insert(held);
    const active = await seed.find(held.hostname);
    await seed.release(held.hostname, ASSET_IDS[0], 2000);
    const seen = state === "active" ? active : await seed.find(held.hostname);
    expect(seen).not.toBeNull();
    expect(await seed.purgeReleasedBefore(2001, 1)).toEqual([held.hostname]);

    const s = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    const next = { ...held, assetId: ASSET_IDS[1], projectId: "p2", createdAt: 3000 };
    expect(await s.insert(next, seen)).toBe("claimed");
    expect(await s.find(held.hostname)).toEqual(next);
    expect((await db.execute("SELECT type, project_id FROM events")).rows).toEqual([
      { type: "site_host.claimed", project_id: "p2" },
    ]);
  });

  test("replacement requires the same claim and writes every column", async () => {
    const s = store();
    const previous = host({
      kind: "custom", verifiedAt: 4, disabledAt: 5, verificationToken: "previous",
      certificateStatus: "active", previews: true, previewsOriginal: true,
    });
    await s.insert(previous);
    await s.release(previous.hostname, ASSET_IDS[0], 6);
    const held = { ...previous, assetId: null, releasedAt: 6 };
    expect(await s.listCertificatesToRelease(10)).toEqual([held]);
    const next = host({ assetId: ASSET_IDS[1], projectId: "p2", createdAt: 8, createdBy: "u2" });
    for (const change of [{ verifiedAt: 7 }, { projectId: "p2" }, { assetId: ASSET_IDS[0] }, { releasedAt: 1 }, { createdAt: 1 }]) {
      expect(await s.insert(next, { ...held, ...change })).toBe("name_taken");
      expect(await s.find(held.hostname)).toEqual(held);
    }
    expect(await s.insert(next, held)).toBe("claimed");
    expect(await s.find(held.hostname)).toEqual(next);
    expect(await s.listCertificatesToRelease(10)).toEqual([]);
  });

  test("update changes nothing for an asset that does not hold the name", async () => {
    const s = store();
    await s.insert(host());
    expect(await s.update(`flood-map${SUFFIX}`, "fedcba9876543210", { verifiedAt: 7000 })).toBe(false);
    expect(await s.find(`flood-map${SUFFIX}`)).toEqual(host());
    expect(await s.update(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", { verifiedAt: 7000 })).toBe(true);
  });

  test("release changes nothing for an asset that does not hold the name", async () => {
    const s = store();
    await s.insert(host());
    expect(await s.release(`flood-map${SUFFIX}`, "fedcba9876543210", 9000)).toBe(false);
    expect(await s.find(`flood-map${SUFFIX}`)).toEqual(host());
    expect(await s.release(`flood-map${SUFFIX}`, "3f9a1c2b4d5e6f70", 9000)).toBe(true);
    expect((await s.find(`flood-map${SUFFIX}`))?.releasedAt).toBe(9000);
  });
});

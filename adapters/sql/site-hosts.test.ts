// `SqlSiteHostStore` against a real SQLite engine, so the SQL the Worker sends
// to D1 is the SQL a test executes (ADR-012 §3, ADR-013 B2).
import { describe, expect, test, vi } from "vitest";
import { MemoryCustomHostnames } from "../memory/custom-hostnames";
import { MemorySiteHostStore } from "../memory/fixture";
import { createSqliteClient } from "../memory/sqlite-node";
import { SqlSiteHostStore } from "./site-hosts";
import { EventRecorder } from "./events";
import { claimSiteHost, purgeReleasedCustomDomains, releaseSiteHost, updateSiteHost, verifySiteHost } from "../../core/site/usecase";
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

describe.each(["SQLite", "memory"])("%s released names", (engine) => {
  const asset = {
    id: ASSET_IDS[0], projectId: "p1", type: "archive" as const, filename: "site.zip",
    contentType: "application/zip", size: 1, createdAt: 0, expiresAt: 0,
  };
  const other = { ...asset, id: ASSET_IDS[1], projectId: "p2" };
  const hostname = host().hostname;
  const day = 86400000;

  async function released(kind: SiteHost["kind"] = "subdomain", verifiedAt: number | null = null) {
    const db = createSqliteClient();
    const ids = new Set(ASSET_IDS);
    const hosts = engine === "memory" ? new MemorySiteHostStore((id) => ids.has(id)) : storeWith(ASSET_IDS, db);
    await hosts.insert(host({ kind, verifiedAt, disabledAt: 4, previews: true, previewsOriginal: true }));
    await hosts.release(host(), 2000);
    const deps = { hosts, suffix: SUFFIX };
    const claim = (target = asset, now = 3000) => claimSiteHost(deps, { asset: target, hostname, userId: "next", now });
    return { deps, hosts, claim, db, ids };
  }

  describe.each([1000, 4000])("reclaim at %i", (now) => {
    test.each(["disable", "enable", "previews", "release"])("the original claim alone accepts a delayed %s operation", async (action) => {
      const db = createSqliteClient();
      const seed = engine === "memory" ? new MemorySiteHostStore() : storeWith(ASSET_IDS, db);
      const hosts = engine === "memory" ? seed : new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
      const deps = { hosts, suffix: SUFFIX };
      const params = { hostname, assetId: asset.id, projectId: asset.projectId, now };
      await seed.insert(host({ disabledAt: action === "enable" ? 1000 : null }));

      const replace = async () => {
        expect(await releaseSiteHost(deps, params)).toEqual({ ok: true });
        const result = await claimSiteHost(deps, { hostname, asset, now, userId: "new" });
        expect(result).toMatchObject({ ok: true, host: { createdAt: Math.max(now, 1001) } });
        if (action === "enable") expect((await updateSiteHost(deps, { ...params, disabled: true })).ok).toBe(true);
      };
      const update = hosts.update.bind(hosts);
      const release = hosts.release.bind(hosts);
      if (action === "release") {
        vi.spyOn(hosts, "release").mockImplementationOnce(async (...args) => {
          await replace();
          return release(...args);
        });
      } else {
        vi.spyOn(hosts, "update").mockImplementationOnce(async (...args) => {
          await replace();
          return update(...args);
        });
      }

      const result = action === "release" ? await releaseSiteHost(deps, params) : await updateSiteHost(deps, {
        ...params, ...(action === "previews" ? { previews: true } : { disabled: action === "disable" }),
      });
      expect(result).toMatchObject({ ok: false, code: "host_not_found" });
      expect(await hosts.find(hostname)).toMatchObject({
        assetId: asset.id, releasedAt: null, createdBy: "new", createdAt: Math.max(now, 1001),
        disabledAt: action === "enable" ? now : null, previews: false,
      });
      if (engine === "SQLite") {
        const events = (await db.execute("SELECT type FROM events ORDER BY seq")).rows.map((row) => row.type);
        expect(events).toEqual(["site_host.released", "site_host.claimed", ...(action === "enable" ? ["site_host.disabled"] : [])]);
      }
    });
  });

  test("an active subdomain stays with its current claim even after a matching read", async () => {
    const hosts = engine === "memory" ? new MemorySiteHostStore() : store();
    await hosts.insert(host());
    const seen = await hosts.find(hostname);
    expect(await hosts.insert(host({ createdAt: 2000 }), seen)).toBe("name_taken");
    expect(await hosts.find(hostname)).toEqual(host());
  });

  test("a released subdomain has no certificate to mark released", async () => {
    const { hosts } = await released();
    expect(await hosts.markCertificateReleased(hostname, host().createdAt)).toBe(false);
    expect((await hosts.find(hostname))?.certificateStatus).toBeNull();
  });

  test("late verification leaves the newer released claim's certificate alone", async () => {
    const hosts = engine === "memory" ? new MemorySiteHostStore() : store();
    const provisioner = new MemoryCustomHostnames();
    const original = host({ kind: "custom", hostname: "map.example.test", verifiedAt: 1, certificateStatus: "pending" });
    const next = { ...original, createdAt: 32 * day, verifiedAt: 32 * day, certificateStatus: "active" };
    await hosts.insert(original);
    vi.spyOn(provisioner, "provision").mockImplementationOnce(async () => {
      await hosts.release(original, 2000);
      await hosts.insert(next, await hosts.find(original.hostname));
      await hosts.release(next, 33 * day);
      return { status: "active" };
    });
    const result = await verifySiteHost({ hosts, suffix: SUFFIX, provisioner }, { assetId: asset.id, hostname: original.hostname });
    expect(result).toMatchObject({ ok: false, code: "host_not_found" });
    expect(await hosts.find(original.hostname)).toMatchObject({ createdAt: next.createdAt, releasedAt: 33 * day, certificateStatus: "active" });
    expect(provisioner.deprovisioned).toEqual([]);
  });

  test("a certificate release belongs to one custom claim", async () => {
    const { hosts } = await released("custom", 2);
    const old = (await hosts.find(hostname))!;
    const next = host({ kind: "custom", verifiedAt: 3, certificateStatus: "active", createdAt: 999 });
    expect(await hosts.insert(next, old)).toBe("claimed");
    const current = (await hosts.find(hostname))!;
    expect(current.createdAt).toBe(1001);
    expect(await hosts.release(current, 4000)).toBe(true);
    expect(await hosts.markCertificateReleased(hostname, old.createdAt)).toBe(false);
    expect((await hosts.find(hostname))?.certificateStatus).toBe("active");
    expect(await hosts.markCertificateReleased(hostname, current.createdAt)).toBe(true);
  });

  test("99 released and 20 active subdomains can all become released", async () => {
    const { hosts, claim, deps } = await released();
    const add = (hostname: string) => claimSiteHost(deps, { asset, hostname, userId: "u1" });
    const release = async (name: string) => (await releaseSiteHost(deps, { hostname: name, assetId: asset.id, now: 3000 })).ok;
    for (let i = 1; i < 99; i++) {
      expect((await add(`past-${i}`)).ok).toBe(true);
      expect(await release(`past-${i}`)).toBe(true);
    }
    const names = Array.from({ length: 20 }, (_, i) => `now-${i}`);
    const pair = await Promise.all([add(names[0]), add(names[1])]);
    expect(pair.map((r) => r.ok)).toEqual([true, true]);
    for (const name of names.slice(2)) expect((await add(name)).ok).toBe(true);
    expect(await add("extra")).toMatchObject({ code: "limit_reached", detail: "project has reached its limit of 20 site names" });
    for (const name of names) expect(await release(name)).toBe(true);
    expect(await add("extra")).toMatchObject({ code: "limit_reached", detail: expect.stringContaining("119") });
    expect(await hosts.listReleasedByProject(asset.projectId, 0)).toHaveLength(119);
    expect((await claim()).ok).toBe(true);
    expect(await add("extra")).toMatchObject({ code: "limit_reached", detail: expect.stringContaining("118") });
  });

  test("a release during a claim fills the last released slot", async () => {
    const { hosts, deps, claim } = await released();
    for (let i = 1; i <= 99; i++) {
      const name = `site-${i}${SUFFIX}`;
      await hosts.insert(host({ hostname: name }));
      if (i < 99) await hosts.release(host({ hostname: name }), i);
    }
    const add = (target = asset) => claimSiteHost(deps, { asset: target, hostname: "fresh", userId: null });
    vi.spyOn(hosts, "find").mockImplementationOnce(async () => {
      expect(await hosts.release(host({ hostname: `site-99${SUFFIX}` }), 100)).toBe(true);
      return null;
    });
    const denied = await add();
    expect(denied).toMatchObject({ code: "limit_reached", detail: expect.stringMatching(/100.*reclaim.*operator/) });
    expect(await hosts.find(`fresh${SUFFIX}`)).toBeNull();
    const write = vi.spyOn(hosts, "insert");
    expect(await add()).toEqual(denied);
    expect(write).not.toHaveBeenCalled();
    expect((await add(other)).ok).toBe(true);
    expect((await claimSiteHost(deps, { asset, hostname: "maps.example.org", kind: "custom", userId: null })).ok).toBe(true);
    expect(await hosts.release((await hosts.find("maps.example.org"))!, 200)).toBe(true);
    expect(await hosts.countByProject(asset.projectId)).toEqual({ active: 0, released: 100 });
    expect((await claim()).ok).toBe(true);
    expect((await claimSiteHost(deps, { asset, hostname: "new-name", userId: null })).ok).toBe(true);
  });

  test("released lists include only this project's held names, newest first", async () => {
    const { hosts } = await released();
    for (const [name, time] of [["old", 100], ["recent", 3000], ["unverified", 4000], ["other", 5000]] as const) {
      const id = name === "other" ? other.id : asset.id;
      await hosts.insert(host({ hostname: name, kind: "custom", verifiedAt: name === "unverified" ? null : 1,
        assetId: id, projectId: name === "other" ? other.projectId : asset.projectId }));
      await hosts.release(host({ hostname: name, assetId: id }), time);
    }
    await hosts.insert(host({ hostname: "live" }));
    expect((await hosts.listReleasedByProject(asset.projectId, 100)).map((h) => h.hostname)).toEqual(["recent", hostname]);
    expect((await hosts.listByProject(asset.projectId)).map((h) => h.hostname)).toEqual(["live"]);
  });

  test.each([29, 31, 3653])("the project keeps its name after %i days", async (days) => {
    const { deps, hosts, claim } = await released();
    const now = 2000 + days * day;
    const taken = { ok: false, code: "name_taken", detail: "name is taken" };
    expect(await claim(other, now)).toEqual(taken);
    expect(await purgeReleasedCustomDomains(deps, { now })).toEqual([]);
    expect(await claim(other, now)).toEqual(taken);
    expect((await claim(asset, now)).ok).toBe(true);
    expect(await hosts.find(hostname)).toMatchObject({
      assetId: asset.id, createdBy: "next", createdAt: now, disabledAt: null, previews: false, releasedAt: null,
    });
    expect((await hosts.find(hostname))?.previewsOriginal).toBeFalsy();
  });

  test("only one concurrent claim by the owner succeeds", async () => {
    const { claim } = await released();
    const results = await Promise.all([claim(other), claim(), claim()]);
    expect(results.map((r) => r.ok || r.code)).toEqual(["name_taken", true, "name_taken"]);
  });

  test("the store checks the owner and both kinds at replacement", async () => {
    const { hosts, deps, claim } = await released();
    const seen = (await hosts.find(hostname))!;
    const insert = vi.spyOn(hosts, "insert");
    expect(await claim(other)).toMatchObject({ ok: false, code: "name_taken" });
    const custom = { ...deps, suffix: ".new.example.test" };
    expect(await claimSiteHost(custom, { asset, hostname, kind: "custom", userId: null, now: 40 * day }))
      .toEqual({ ok: false, code: "name_taken", detail: "name is taken" });
    expect(insert).not.toHaveBeenCalled();
    expect(await hosts.insert(host({ assetId: other.id, projectId: other.projectId }), seen)).toBe("name_taken");
    expect(await hosts.insert(host({ kind: "custom" }), seen)).toBe("name_taken");
    expect(await hosts.insert(host(), { ...seen, kind: "custom" })).toBe("name_taken");
    expect(await hosts.find(hostname)).toEqual(seen);
  });

  test("a missing target asset leaves the released name held", async () => {
    const { hosts, claim, db, ids } = await released();
    const seen = (await hosts.find(hostname))!;
    vi.spyOn(hosts, "find").mockImplementationOnce(async () => {
      ids.delete(asset.id);
      if (engine === "SQLite") await db.execute("DELETE FROM assets WHERE id = ?1", [asset.id]);
      return seen;
    });
    expect(await claim()).toMatchObject({ code: "asset_not_found" });
    expect(await hosts.find(hostname)).toEqual(seen);
  });

  test.each([null, 1000])("only verified custom domains wait 30 days (verified at %s)", async (verifiedAt) => {
    const { hosts, deps } = await released("custom", verifiedAt);
    const claim = (now: number) => claimSiteHost({ ...deps, suffix: ".new.example.test" },
      { asset, hostname, kind: "custom", userId: null, now });
    if (verifiedAt) {
      expect(await claim(2000 + 30 * day - 1)).toMatchObject({ code: "name_released" });
      expect((await claim(2000 + 30 * day)).ok).toBe(true);
    } else {
      expect((await claim(2000)).ok).toBe(true);
    }
    expect(await hosts.release((await hosts.find(hostname))!, 31 * day)).toBe(true);
    expect(await purgeReleasedCustomDomains(deps, { now: 62 * day })).toEqual([hostname]);
  });
});

describe("site claims", () => {
  const asset = {
    id: ASSET_IDS[1], projectId: "p2", type: "archive" as const, filename: "site.zip",
    contentType: "application/zip", size: 1, createdAt: 0, expiresAt: 0,
  };

  test("a new subdomain refused at the write records no claim event", async () => {
    const db = createSqliteClient();
    storeWith(ASSET_IDS, db);
    await db.execute(`WITH RECURSIVE names(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM names WHERE i < 100)
      INSERT INTO site_hosts(hostname, project_id, kind, released_at, created_at)
      SELECT 'name-' || i, 'p1', 'subdomain', i, 0 FROM names`);
    const hosts = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    expect(await hosts.insert(host())).toEqual({ released: 100 });
    expect((await db.execute("SELECT type FROM events")).rows).toEqual([]);
    expect(await hosts.find(host().hostname)).toBeNull();
  });

  test("release and reclaim record one event each for the corresponding asset", async () => {
    const db = createSqliteClient();
    const seed = storeWith([...ASSET_IDS, "previous"], db);
    const hostname = host().hostname;
    await seed.insert(host({ assetId: "previous", projectId: "p2" }));
    const hosts = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    await hosts.release(host({ assetId: "previous" }), 2000);
    expect((await claimSiteHost({ hosts, suffix: SUFFIX }, { asset, hostname, userId: "u2", now: 3000 })).ok).toBe(true);
    expect((await db.execute("SELECT type, asset_id FROM events ORDER BY rowid")).rows).toEqual([
      { type: "site_host.released", asset_id: "previous" }, { type: "site_host.claimed", asset_id: asset.id },
    ]);
  });

  test("the last slot goes to one claim and records one event", async () => {
    const db = createSqliteClient();
    const seed = storeWith(ASSET_IDS, db);
    await seed.insert(host());
    await seed.insert(host({ hostname: "past", assetId: asset.id, projectId: asset.projectId }));
    await seed.release(host({ hostname: "past", assetId: asset.id }), 5);
    for (let i = 1; i < SITE_HOST_QUOTA; i++) {
      await seed.insert(host({ hostname: `site-${i}${SUFFIX}`, assetId: asset.id, projectId: asset.projectId }));
    }
    const hosts = new SqlSiteHostStore(db, new EventRecorder(db, { webhooks: false }));
    const results = await Promise.all(["harbor", "inlet"].map((hostname) =>
      claimSiteHost({ hosts, suffix: SUFFIX }, { asset, hostname, userId: "u2" })));
    expect(results).toMatchObject([
      { ok: true },
      { ok: false, code: "limit_reached", detail: "project has reached its limit of 20 site names" },
    ]);
    expect((await hosts.countByProject("p2")).active).toBe(20);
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
      if (change === "verified") await seed.update(current, { verifiedAt: 7 });
      if (change === "released") await seed.release(current, 8);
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

    await s.update(host(), { disabledAt: 4000 });
    expect(await s.find(hostname)).toEqual(host({ disabledAt: 4000 }));

    // previews alone leaves disabled_at where it was, and the other way round.
    await s.update(host(), { previews: true });
    expect(await s.find(hostname)).toEqual(host({ disabledAt: 4000, previews: true, previewsOriginal: true }));

    await s.update(host(), { disabledAt: null });
    expect(await s.find(hostname)).toEqual(host({ disabledAt: null, previews: true, previewsOriginal: true }));

    // An empty patch issues no statement at all.
    await s.update(host(), {});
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
    await s.update(host({ hostname: "map.city.example.jp" }), { verifiedAt: 7000, certificateStatus: "pending" });
    expect(await s.find("map.city.example.jp")).toEqual(
      host({ ...custom, verifiedAt: 7000, certificateStatus: "pending" }),
    );

    // …and the single-row GET refreshes only the certificate afterwards.
    await s.update(host({ hostname: "map.city.example.jp" }), { certificateStatus: "active" });
    expect(await s.find("map.city.example.jp")).toEqual(
      host({ ...custom, verifiedAt: 7000, certificateStatus: "active" }),
    );

    // A subdomain keeps both columns null through a B3/B4 patch.
    await s.insert(host());
    await s.update(host(), { previews: true });
    const row = await s.find(`flood-map${SUFFIX}`);
    expect(row?.verificationToken).toBeNull();
    expect(row?.certificateStatus).toBeNull();
  });

  test("update never revives a released row", async () => {
    const s = store();
    const hostname = `flood-map${SUFFIX}`;
    await s.insert(host({ disabledAt: 4000 }));
    await s.release(host(), 9000);

    await s.update(host(), { disabledAt: null, previews: true });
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
    await s.release(host(), 9000);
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

    await s.release(host({ hostname: `a${SUFFIX}`, createdAt: 2000 }), 5000);
    expect((await s.listByAsset("3f9a1c2b4d5e6f70")).map((h) => h.hostname)).toEqual([
      `b${SUFFIX}`, `c${SUFFIX}`,
    ]);
    expect((await s.countByProject("p1")).active).toBe(2);
  });

  test("release sets released_at and nulls asset_id", async () => {
    const s = store();
    await s.insert(host());
    await s.release(host(), 9000);
    const row = await s.find(`flood-map${SUFFIX}`);
    expect(row).toMatchObject({ releasedAt: 9000, assetId: null, projectId: "p1" });
  });

  test("releasing twice keeps the first release time", async () => {
    const s = store();
    await s.insert(host());
    await s.release(host(), 9000);
    await s.release(host(), 20000);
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
    await s.release(host({ hostname: "b.example.com" }), 2000);
    await s.release(host({ hostname: "a.example.com" }), 1000);
    await s.release(host({ hostname: "unverified.example.com" }), 1000);
    await s.release(host({ hostname: `sub${SUFFIX}` }), 1000);

    expect((await s.listCertificatesToRelease(10)).map((h) => h.hostname)).toEqual(["a.example.com", "b.example.com"]);
    expect((await s.listCertificatesToRelease(1)).map((h) => h.hostname)).toEqual(["a.example.com"]);

    await s.markCertificateReleased("a.example.com", 1000);
    // An active row is never marked: the guard is released_at IS NOT NULL.
    await s.markCertificateReleased("live.example.com", 1000);
    expect((await s.listCertificatesToRelease(10)).map((h) => h.hostname)).toEqual(["b.example.com"]);
    expect((await s.find("live.example.com"))?.certificateStatus).toBe("active");
  });

  test("cleanup takes only custom domains past the cutoff, bounded by limit", async () => {
    const s = store();
    await s.insert(host({ kind: "custom", hostname: `old${SUFFIX}` }));
    await s.insert(host({ kind: "custom", hostname: `older${SUFFIX}` }));
    await s.insert(host({ kind: "custom", hostname: `fresh${SUFFIX}` }));
    await s.insert(host({ kind: "custom", hostname: `active${SUFFIX}` }));
    await s.release(host({ hostname: `old${SUFFIX}` }), 2000);
    await s.release(host({ hostname: `older${SUFFIX}` }), 1000);
    await s.release(host({ hostname: `fresh${SUFFIX}` }), 9000);

    expect(await s.purgeCustomDomainsBefore(5000, 1)).toEqual([`older${SUFFIX}`]);
    expect(await s.purgeCustomDomainsBefore(5000, 10)).toEqual([`old${SUFFIX}`]);
    expect(await s.purgeCustomDomainsBefore(5000, 10)).toEqual([]);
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
    await seed.release(held, 2000);
    const seen = state === "active" ? active : await seed.find(held.hostname);
    expect(seen).not.toBeNull();
    expect(await seed.purgeCustomDomainsBefore(2001, 1)).toEqual([held.hostname]);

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
    await s.release(previous, 6);
    const held = { ...previous, assetId: null, releasedAt: 6 };
    expect(await s.listCertificatesToRelease(10)).toEqual([held]);
    const next = host({ assetId: ASSET_IDS[1], projectId: "p2", createdAt: 8, createdBy: "u2" });
    for (const change of [{ verifiedAt: 7 }, { projectId: "p2" }, { assetId: ASSET_IDS[0] }, { releasedAt: 1 }, { createdAt: 1 }]) {
      expect(await s.insert(next, { ...held, ...change })).toBe("name_taken");
      expect(await s.find(held.hostname)).toEqual(held);
    }
    expect(await s.insert(next, held)).toBe("claimed");
    expect(await s.find(held.hostname)).toEqual({ ...next, createdAt: previous.createdAt + 1 });
    expect(await s.listCertificatesToRelease(10)).toEqual([]);
  });

  test("update changes nothing for an asset that does not hold the name", async () => {
    const s = store();
    await s.insert(host());
    expect(await s.update(host({ assetId: ASSET_IDS[1] }), { verifiedAt: 7000 })).toBe(false);
    expect(await s.find(`flood-map${SUFFIX}`)).toEqual(host());
    expect(await s.update(host(), { verifiedAt: 7000 })).toBe(true);
  });

  test("release changes nothing for an asset that does not hold the name", async () => {
    const s = store();
    await s.insert(host());
    expect(await s.release(host({ assetId: ASSET_IDS[1] }), 9000)).toBe(false);
    expect(await s.find(`flood-map${SUFFIX}`)).toEqual(host());
    expect(await s.release(host(), 9000)).toBe(true);
    expect((await s.find(`flood-map${SUFFIX}`))?.releasedAt).toBe(9000);
  });
});

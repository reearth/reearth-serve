/**
 * A whole app built from in-memory fakes, for tests that exercise delivery
 * behaviour end to end (file handler, site hosts).
 *
 * Not a production module and not exported from one: it lives here so the file
 * and site suites share one seeded asset set instead of keeping two copies in
 * step. IDs are ID-shaped (16 lowercase hex) because site hosts only resolve
 * labels of that shape (ADR-013 B1).
 */

import { createApp } from "../../core/app";
import type { Deps } from "../../core/types";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";
import type { SiteHosting } from "../../shared/api";
import { AssetGone, AssetStillNeeded, HoldLost, NotCurrent, ProjectGone, type AccessChange, type AssetPatch, type AssetProtection, type ListResult, type MetadataStore, type OpenAccess, type ServedAsset, type VersionPatch, type VersionStore } from "../../core/asset/repository";
import { hashPassword } from "../../core/access/password";
import type { Session, SessionStore } from "../../core/session/repository";
import { CERTIFICATE_RELEASED, claimTime, RELEASED_SUBDOMAIN_QUOTA, SITE_HOST_QUOTA, type SiteHost, type SiteHostClaim, type SiteHostInsertResult, type SiteHostPatch, type SiteHostStore } from "../../core/site/repository";
import { SqlRequestLimits } from "../sql/request-limits";
import { createSqliteClient } from "./sqlite-node";
import { MemoryFileStorage } from "./storage";
import { MemoryCompatStore } from "./compat";
import type { CompatPublish } from "../../core/compat/repository";
import { MemoryKeyValue } from "./memory-kv";
import { MemoryDnsResolver } from "./dns";
import { MemoryCustomHostnames } from "./custom-hostnames";
import { SimpleAuthorizer } from "../../core/auth/permissions";
import type { MemberStore } from "../../core/member/repository";
import type { Tenancy, TenantScope } from "../../core/tenancy/port";
import { withServiceClients } from "../../core/tenancy/service-clients";
import { createArchiveCache } from "../../core/archive";
import { NO_ARCHIVE_SETTINGS } from "../../core/asset/archive-settings";
import { checkExpiryChange } from "../../core/asset/usecase/set-expiry";

/** Archive asset, active version {@link VERSION_ID}. */
export const ASSET_ID = "3f9a1c2b4d5e6f70";
export const VERSION_ID = "0123456789abcdef";
/** Single-file asset from before ADR-005: no version row, legacy layout. */
export const SINGLE_FILE_ID = "fedcba9876543210";

export const INDEX_HTML = "<!doctype html><title>site</title>";
export const DOCS_HTML = "<!doctype html><title>docs</title>";
export const APP_JS = "console.log('hello from a bundle that is long enough to matter')";
// Fixed bytes: gzipSync writes the host OS into the header, so its output differs between macOS and Linux.
export const APP_JS_GZIP = Uint8Array.from(atob(
  "H4sIAAAAAAAA/wXBQQ6AMAgEwK/srXrxT1gRTCibtPT/znTmYugVtKO5RhDv5IDg3vmEolwK30IwDZrc5ihiSJXOdv63BVCyQAAAAA==",
), (c) => c.charCodeAt(0));
/** The archive's own error page, seeded on demand by {@link seedNotFoundPage}. */
export const NOT_FOUND_HTML = "<!doctype html><title>not found</title><p>gone";

/** A database only for the tests that count something. */
function lazyRequestLimits(): Deps["requestLimits"] {
  let opened: SqlRequestLimits | undefined;
  const limits = () => (opened ??= new SqlRequestLimits(createSqliteClient()));
  return {
    take: (rule, now) => limits().take(rule, now),
    refund: (grant) => limits().refund(grant),
    purge: async (before) => opened?.purge(before) ?? 0,
  };
}

export class MemoryMetadataStore implements MetadataStore {
  readonly assets = new Map<string, AssetMetadata>();
  /**
   * Password material, held apart from the asset rows exactly as the SQL store
   * holds it apart from `AssetMetadata` (ADR-013 B7) — so a test that asserts
   * "no hash in the JSON" is testing the real arrangement, not a fake that
   * could never have leaked one.
   */
  readonly protection = new Map<string, AssetProtection>();
  /** How many times `find` was called: the "public costs nothing" assertion. */
  findCalls = 0;
  /** How many times `findProtection` was called. */
  protectionCalls = 0;

  async save(asset: Omit<AssetMetadata, "access">): Promise<void> {
    this.upsert(asset, undefined);
  }
  create(asset: AssetMetadata): void {
    this.upsert(asset, asset.access);
  }
  private upsert(asset: Omit<AssetMetadata, "access">, initial: AssetMetadata["access"]): void {
    const { access: _, ...row } = asset as AssetMetadata;
    const access = this.assets.get(asset.id)?.access ?? initial;
    this.assets.set(asset.id, access === undefined ? row : { ...row, access });
  }
  async updateExtraction(asset: AssetMetadata): Promise<void> {
    const current = this.assets.get(asset.id);
    if (!current) return;
    const { status, expiresAt, contentEncoding, originalSize, archiveFormat, fileCount, extractedSize, jobId, hosting, container } = asset;
    this.assets.set(asset.id, {
      ...current, status, contentEncoding, originalSize, archiveFormat, fileCount, extractedSize, jobId, hosting, container,
      expiresAt: !current.projectId && current.expiresAt > 0 ? Math.max(current.expiresAt, expiresAt) : current.expiresAt,
    });
  }
  async find(id: string): Promise<AssetMetadata | null> {
    this.findCalls++;
    return this.assets.get(id) ?? null;
  }
  async findProtection(id: string): Promise<AssetProtection | null> {
    this.protectionCalls++;
    const found = this.protection.get(id);
    return found && found.hash ? found : null;
  }
  async setProtection(
    id: string,
    value: AccessChange,
  ): Promise<void> {
    const asset = this.assets.get(id);
    if (!asset) return;
    this.assets.set(id, { ...asset, access: value.access });
    const version = this.protection.get(id)?.version ?? 0;
    if (value.access !== "password") {
      // The counter outlives the hash, as it does in SQL.
      this.protection.set(id, { hash: "", salt: "", version });
      return;
    }
    this.protection.set(id, { hash: value.hash, salt: value.salt, version: version + 1 });
  }
  async setAccessIfStill(id: string, from: OpenAccess, to: OpenAccess): Promise<boolean> {
    const asset = this.assets.get(id);
    if (!asset || (asset.access ?? "public") !== from) return false;
    await this.setProtection(id, { access: to });
    return true;
  }
  /**
   * The patch the SQL store applies, applied here too.
   *
   * It used to be a no-op, which was enough while nothing in the delivery path
   * read a mutable field. ADR-013 C1's `spa` is read by the file handler on
   * every miss, so a test that PATCHes it has to see it afterwards.
   */
  async update(
    id: string,
    patch: AssetPatch,
    options?: { checkExpiry: true },
  ): Promise<boolean> {
    if (Object.values(patch).every((value) => value === undefined)) return true;
    const asset = this.assets.get(id);
    if (!asset) return false;
    if (options?.checkExpiry && patch.expiresAt !== undefined && !checkExpiryChange(asset, patch.expiresAt).ok) return false;
    const next = { ...asset };
    if (patch.activeVersionId !== undefined) next.activeVersionId = patch.activeVersionId ?? undefined;
    if (patch.expiresAt !== undefined) next.expiresAt = patch.expiresAt;
    if (patch.description !== undefined) next.description = patch.description ?? undefined;
    if (patch.userMeta !== undefined) next.userMeta = patch.userMeta ?? undefined;
    if (patch.spa !== undefined) next.spa = patch.spa;
    this.assets.set(id, next);
    return true;
  }
  async delete(id: string): Promise<void> {
    this.assets.delete(id);
    this.protection.delete(id);
  }
  async list(): Promise<{ items: AssetMetadata[]; cursor?: string }> {
    return { items: [...this.assets.values()] };
  }
}

export class MemoryVersionStore implements VersionStore {
  readonly versions = new Map<string, AssetVersion>();
  constructor(private readonly assetOf: (assetId: string) => AssetMetadata | undefined) {}
  async save(version: AssetVersion): Promise<AssetVersion> {
    this.versions.set(version.id, version);
    return version;
  }
  async find(id: string): Promise<AssetVersion | null> {
    const version = this.versions.get(id);
    return version ? { ...version } : null;
  }
  async findByAssetId(assetId: string): Promise<ListResult<AssetVersion>> {
    return { items: [...this.versions.values()].filter((v) => v.assetId === assetId) };
  }
  async findLatest(assetId: string): Promise<AssetVersion | null> {
    const all = (await this.findByAssetId(assetId)).items.sort((a, b) => b.version - a.version);
    return all[0] ?? null;
  }
  async findServed(id: string): Promise<ServedAsset | null> {
    const version = this.versions.get(id);
    const parent = !this.assetOf(id) && version && this.assetOf(version.assetId);
    return parent ? { asset: parent, version } : this.served(id);
  }
  async findCurrent(assetId: string): Promise<(ServedAsset & { count: number }) | null> {
    return this.served(assetId);
  }
  private served(assetId: string): (ServedAsset & { count: number }) | null {
    const asset = this.assetOf(assetId);
    if (!asset) return null;
    const own = [...this.versions.values()].filter((v) => v.assetId === assetId).sort((a, b) => b.version - a.version);
    return { asset, version: this.versions.get(asset.activeVersionId ?? "") ?? own[0] ?? null, count: own.length };
  }
  async findByAssetAndNumber(assetId: string, version: number): Promise<AssetVersion | null> {
    const all = (await this.findByAssetId(assetId)).items;
    return all.find((v) => v.version === version) ?? null;
  }
  /**
   * The patch the SQL store applies. It was a no-op while nothing read a
   * mutable version field; ADR-013 C3's `hosting` is read by the file handler
   * on every request, so a test that completes a job has to see it afterwards.
   */
  async update(
    id: string,
    patch: VersionPatch & Pick<AssetVersion, "hosting">,
  ): Promise<void> {
    const version = this.versions.get(id);
    if (!version) return;
    const next = { ...version };
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.userMeta !== undefined) next.userMeta = patch.userMeta ?? undefined;
    if (patch.hosting !== undefined) next.hosting = patch.hosting;
    this.versions.set(id, next);
  }
  async delete(id: string): Promise<void> {
    this.versions.delete(id);
  }
  async deleteByAssetId(assetId: string): Promise<{ totalSize: number; count: number }> {
    const items = (await this.findByAssetId(assetId)).items;
    for (const v of items) this.versions.delete(v.id);
    return { totalSize: items.reduce((n, v) => n + v.size, 0), count: items.length };
  }
  async count(assetId: string): Promise<number> {
    return (await this.findByAssetId(assetId)).items.length;
  }
}

export class MemorySessionStore implements SessionStore {
  readonly sessions = new Map<string, Session>();
  async save(session: Session): Promise<void> {
    this.sessions.set(session.id, session);
  }
  async find(id: string): Promise<Session | null> {
    return this.sessions.get(id) ?? null;
  }
}

/** In-memory `site_hosts` (ADR-013 B2), with the SQL store's semantics. */
export class MemorySiteHostStore implements SiteHostStore {
  readonly hosts = new Map<string, SiteHost>();

  /** The `EXISTS (… assets …)` half of the SQL insert; omitted, every asset exists. */
  constructor(private readonly assetExists?: (assetId: string) => boolean) {}

  async find(hostname: string): Promise<SiteHost | null> {
    return this.hosts.get(hostname) ?? null;
  }
  async listByAsset(assetId: string): Promise<SiteHost[]> {
    return this.active().filter((h) => h.assetId === assetId);
  }
  async listByProject(projectId: string): Promise<SiteHost[]> {
    return this.active().filter((h) => h.projectId === projectId);
  }
  async listReleasedByProject(projectId: string, customReleasedAfter: number): Promise<SiteHost[]> {
    return [...this.hosts.values()]
      .filter((h) => h.projectId === projectId && h.releasedAt !== null &&
        (h.kind === "subdomain" || (h.verifiedAt !== null && h.releasedAt > customReleasedAfter)))
      .sort((a, b) => b.releasedAt! - a.releasedAt! || (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0));
  }
  async insert(host: SiteHost, seen: SiteHost | null = null): Promise<SiteHostInsertResult> {
    const current = this.hosts.get(host.hostname);
    const keys = ["assetId", "projectId", "createdAt", "verifiedAt", "releasedAt", "kind"] as const;
    if (current && (!seen || keys.some((key) => current[key] !== seen[key]))) return "name_taken";
    if (current?.kind === "subdomain" &&
      (current.releasedAt === null || current.projectId !== host.projectId || host.kind !== "subdomain")) return "name_taken";
    if (host.assetId === null || (this.assetExists && !this.assetExists(host.assetId))) return "asset_not_found";
    const { active, released } = this.counts(host.projectId);
    if (active >= SITE_HOST_QUOTA) return "limit_reached";
    if (host.kind === "subdomain" && current?.kind !== "subdomain" && released >= RELEASED_SUBDOMAIN_QUOTA) {
      return { released };
    }
    this.hosts.set(host.hostname, { ...host, createdAt: claimTime(host.createdAt, seen) });
    return "claimed";
  }
  async update({ hostname, assetId, createdAt }: SiteHostClaim, patch: SiteHostPatch): Promise<boolean> {
    const host = this.hosts.get(hostname);
    if (!host || host.assetId !== assetId || host.createdAt !== createdAt || host.releasedAt !== null) return false;
    this.hosts.set(hostname, {
      ...host,
      ...(patch.disabledAt !== undefined && { disabledAt: patch.disabledAt }),
      ...(patch.previews !== undefined && { previews: patch.previews, previewsOriginal: patch.previews }),
      ...(patch.verifiedAt !== undefined && { verifiedAt: patch.verifiedAt }),
      ...(patch.certificateStatus !== undefined && { certificateStatus: patch.certificateStatus }),
    });
    return true;
  }
  async release({ hostname, assetId, createdAt }: SiteHostClaim, releasedAt: number): Promise<boolean> {
    const host = this.hosts.get(hostname);
    if (!host || host.assetId !== assetId || host.createdAt !== createdAt || host.releasedAt !== null) return false;
    this.hosts.set(hostname, { ...host, releasedAt, assetId: null });
    return true;
  }
  /** What `SqlAtomicWrites.deleteAsset` does to `site_hosts`; not on the port. */
  releaseByAsset(assetId: string, releasedAt: number): SiteHost[] {
    const released: SiteHost[] = [];
    for (const host of this.active()) {
      if (host.assetId !== assetId) continue;
      const row = { ...host, releasedAt, assetId: null };
      this.hosts.set(host.hostname, row);
      released.push(row);
    }
    return released;
  }
  async listCertificatesToRelease(limit: number): Promise<SiteHost[]> {
    return [...this.hosts.values()]
      .filter((h) => h.releasedAt !== null && h.kind === "custom" && h.verifiedAt !== null
        && h.certificateStatus !== CERTIFICATE_RELEASED)
      .sort((a, b) => (a.releasedAt ?? 0) - (b.releasedAt ?? 0))
      .slice(0, limit);
  }
  async markCertificateReleased(hostname: string, createdAt: number): Promise<boolean> {
    const host = this.hosts.get(hostname);
    if (!host || host.createdAt !== createdAt || host.kind !== "custom" || host.releasedAt === null) return false;
    this.hosts.set(hostname, { ...host, certificateStatus: CERTIFICATE_RELEASED });
    return true;
  }
  async countByProject(projectId: string) {
    return this.counts(projectId);
  }
  private counts(projectId: string) {
    let active = 0;
    let released = 0;
    for (const h of this.hosts.values()) {
      if (h.projectId !== projectId) continue;
      if (h.releasedAt === null) active++;
      else if (h.kind === "subdomain") released++;
    }
    return { active, released };
  }
  async purgeCustomDomainsBefore(before: number, limit: number): Promise<string[]> {
    const due = [...this.hosts.values()]
      .filter((h) => h.kind === "custom" && h.releasedAt !== null && h.releasedAt < before)
      .sort((a, b) => (a.releasedAt ?? 0) - (b.releasedAt ?? 0))
      .slice(0, limit);
    for (const host of due) this.hosts.delete(host.hostname);
    return due.map((h) => h.hostname);
  }

  private active(): SiteHost[] {
    return [...this.hosts.values()]
      .filter((h) => h.releasedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
}

/** The `SIGNING_SECRET` the fixture's app is built with (ADR-013 B7). */
export const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long";

/**
 * PBKDF2 iterations for tests.
 *
 * Production is 100 000, which is tens of milliseconds per check — fine
 * once per login, ruinous across a suite that does it dozens of times. The
 * count travels inside the stored hash, so a test hash verifies through exactly
 * the same code path as a production one.
 */
export const TEST_ITERATIONS = 1000;

export function seedImageVersion(versions: MemoryVersionStore) {
  versions.versions.set(VERSION_ID, {
    id: VERSION_ID, assetId: ASSET_ID, version: 1, createdAt: 0,
    type: "file", filename: "photo.png", contentType: "image/png", size: 100, status: "ready",
  });
}

/** Protect a seeded asset with `password`, the way the PATCH endpoint would. */
export async function protect(
  metadata: MemoryMetadataStore,
  id: string,
  password: string,
): Promise<void> {
  const { hash, salt } = await hashPassword(password, { iterations: TEST_ITERATIONS });
  await metadata.setProtection(id, { access: "password", hash, salt });
}

/**
 * Put `404.html` at the root of the seeded archive's active version (ADR-013 C1).
 *
 * Not seeded by default: "no error page" is the state most of the delivery
 * suite asserts against, and a test that wants one says so.
 */
export async function seedNotFoundPage(
  storage: MemoryFileStorage,
  body = NOT_FOUND_HTML,
): Promise<void> {
  await storage.put(
    `assets/${ASSET_ID}/v/${VERSION_ID}/files/404.html`,
    stream(bytes(body)),
    "text/html; charset=utf-8",
    body.length,
  );
}

/**
 * Put an extra entry at a path inside the seeded archive's active version.
 *
 * The delivery suites need a second file more often than they need a second
 * asset: a rewrite target, a control file the handler must refuse to serve.
 */
export async function seedEntry(
  storage: MemoryFileStorage,
  path: string,
  body: string,
  contentType = "text/html; charset=utf-8",
): Promise<void> {
  await storage.put(
    `assets/${ASSET_ID}/v/${VERSION_ID}/files/${path}`,
    stream(bytes(body)),
    contentType,
    body.length,
  );
}

/**
 * Put parsed `_headers` / `_redirects` rules on the seeded version
 * (ADR-013 C3), the way the extraction-completion hook would.
 */
export function seedHosting(
  versions: MemoryVersionStore,
  hosting: SiteHosting,
  versionId = VERSION_ID,
): void {
  const version = versions.versions.get(versionId);
  if (!version) throw new Error(`seedHosting: no version ${versionId}`);
  versions.versions.set(versionId, { ...version, hosting });
}

/** A dependency the test does not expect to be touched; calling it fails loudly. */
export function unused<T>(name: string): T {
  return new Proxy({} as object, {
    get() {
      throw new Error(`fake dependency "${name}" was called unexpectedly`);
    },
  }) as T;
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function stream(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(data);
      c.close();
    },
  });
}

export async function fixture(overrides?: Partial<Deps>) {
  const metadata = new MemoryMetadataStore();
  const versions = new MemoryVersionStore((id) => metadata.assets.get(id));
  const storage = new MemoryFileStorage();
  const siteHosts = new MemorySiteHostStore((id) => metadata.assets.has(id));
  const cache = new MemoryKeyValue();
  const compat = new MemoryCompatStore(
    (assetId) => [...versions.versions.values()].filter((v) => v.assetId === assetId),
    async (projectId) => (await deps.projects.find(projectId)) !== null,
    (prefix) => void deps.pendingCleanup.add(prefix),
  );
  // Custom domains (ADR-013 B5): a resolver with no records — a test publishes
  // the one it wants found — and a provisioner that issues instantly.
  const dns = new MemoryDnsResolver();
  const customHostnames = new MemoryCustomHostnames();

  // Archive asset with an active version, extracted into the versioned layout.
  // app.js is stored gzip the way the extractor transmuxes deflate entries.
  metadata.assets.set(ASSET_ID, {
    id: ASSET_ID,
    filename: "site.zip",
    contentType: "application/zip",
    size: 3,
    createdAt: 0,
    expiresAt: 0,
    type: "archive",
    status: "ready",
    fileCount: 3,
  });
  versions.versions.set(VERSION_ID, {
    id: VERSION_ID,
    assetId: ASSET_ID,
    version: 1,
    filename: "site.zip",
    contentType: "application/zip",
    size: 3,
    createdAt: 0,
    type: "archive",
    status: "ready",
    fileCount: 3,
  });
  const prefix = `assets/${ASSET_ID}/v/${VERSION_ID}`;
  // The version records the hash of its archive object, as an ADR-017 upload
  // would; the legacy single-file asset below predates ADR-017 and has none.
  const archive = await storage.put(`${prefix}/site.zip`, stream(bytes("PK\x03")), "application/zip", 3);
  versions.versions.set(VERSION_ID, { ...versions.versions.get(VERSION_ID)!, sha256: archive.sha256, integrity: "verified" });
  await storage.put(`${prefix}/files/index.html`, stream(bytes(INDEX_HTML)), "text/html; charset=utf-8", INDEX_HTML.length);
  await storage.put(`${prefix}/files/docs/index.html`, stream(bytes(DOCS_HTML)), "text/html; charset=utf-8", DOCS_HTML.length);
  await storage.put(`${prefix}/files/assets/app.js`, stream(APP_JS_GZIP), "text/javascript", APP_JS_GZIP.byteLength, { contentEncoding: "gzip" });

  // Legacy single-file asset with no version row.
  const geojson = '{"type":"FeatureCollection","features":[]}';
  metadata.assets.set(SINGLE_FILE_ID, {
    id: SINGLE_FILE_ID,
    filename: "data.geojson",
    contentType: "application/geo+json",
    size: geojson.length,
    createdAt: 0,
    expiresAt: 0,
  });
  await storage.put(`assets/${SINGLE_FILE_ID}/data.geojson`, stream(bytes(geojson)), "application/geo+json", geojson.length);

  /** See `AtomicWrites.createVersion`'s `replaces`. */
  function servedBy(assetId: string): string | null {
    const asset = metadata.assets.get(assetId);
    if (!asset) return null;
    const own = [...versions.versions.values()].filter((v) => v.assetId === assetId).sort((a, b) => b.version - a.version);
    return (own.find((v) => v.id === asset.activeVersionId) ?? own[0] ?? asset).id;
  }

  /**
   * The memory side of `SqlAtomicWrites`' publish batch; see `compatPublish`.
   * The caller writes its rows before it awaits `reclaim`, so a failing queue
   * never leaves a committed session without its row, and the publish stands
   * once its rows apply.
   */
  function published(publish: CompatPublish): { generation: number; reclaim: () => Promise<void> } {
    if (publish.hold.replaces !== undefined && publish.hold.replaces !== servedBy(publish.hold.assetId)) throw new HoldLost();
    const generation = compat.publish(publish);
    if (generation === null) throw new HoldLost();
    return {
      generation,
      reclaim: async () => {
        for (const prefix of publish.reclaim) {
          await deps.pendingCleanup.add(prefix).catch((e: unknown) => console.warn(`Failed to queue ${prefix} for cleanup:`, e));
        }
      },
    };
  }

  const deps: Deps = {
    metadata,
    versions,
    storage,
    writes: {
      async createAsset({ asset, publish }) {
        if (asset.projectId && !(await deps.projects.find(asset.projectId))) throw new ProjectGone();
        const done = publish ? published(publish) : null;
        metadata.create(asset);
        await done?.reclaim();
        return { generation: done?.generation ?? null };
      },
      async createVersion({ version, publish, replaces }) {
        if (replaces != null && replaces !== servedBy(version.assetId)) throw new NotCurrent();
        const done = publish ? published(publish) : null;
        if (!metadata.assets.has(version.assetId)) throw new AssetGone();
        const parent = (publish || replaces !== undefined) && metadata.assets.get(version.assetId);
        if (parent) metadata.assets.set(parent.id, { ...parent, activeVersionId: undefined });
        const numbers = [...versions.versions.values()].filter((v) => v.assetId === version.assetId).map((v) => v.version);
        const saved = { ...version, version: Math.max(0, ...numbers) + 1 };
        versions.versions.set(saved.id, saved);
        await done?.reclaim();
        return { ...saved, generation: done?.generation ?? null };
      },
      saveJob: () => { throw new Error('fake dependency "writes.saveJob" was called unexpectedly'); },
      saveVerified: () => { throw new Error('fake dependency "writes.saveVerified" was called unexpectedly'); },
      async deleteVersion({ version }) {
        const parent = metadata.assets.get(version.assetId);
        if (parent?.activeVersionId === version.id) metadata.assets.set(parent.id, { ...parent, activeVersionId: undefined });
        return versions.versions.delete(version.id);
      },
      async deleteAsset({ asset, releasedAt, ifCurrent }) {
        if (ifCurrent !== undefined && ifCurrent !== servedBy(asset.id)) throw new NotCurrent();
        metadata.assets.delete(asset.id);
        for (const [id, v] of versions.versions) if (v.assetId === asset.id) versions.versions.delete(id);
        compat.dropAsset(asset);
        return { releasedSiteHosts: siteHosts.releaseByAsset(asset.id, releasedAt ?? Date.now()) };
      },
      async deleteExpiredAssets({ assets, at }) {
        const needed = assets.some(({ asset: { id } }) => {
          const row = metadata.assets.get(id);
          return row && !(row.expiresAt > 0 && row.expiresAt < at);
        });
        if (needed) throw new AssetStillNeeded();
        const present = assets.filter(({ asset }) => metadata.assets.has(asset.id));
        for (const asset of assets) await deps.writes.deleteAsset(asset);
        return present.map(({ asset }) => asset.id);
      },
      async editUserMeta({ target: { assetId, versionId }, edit, notice, now }) {
        const rows: Map<string, { userMeta?: Record<string, unknown>; originalDeleted?: boolean }> = versionId === null ? metadata.assets : versions.versions;
        const id = versionId ?? assetId;
        const row = rows.get(id);
        if (!row || row.originalDeleted) return null;
        const userMeta = Object.fromEntries(
          Object.entries({ ...(edit.mode === "merge" && row.userMeta), ...edit.values }).filter(([, value]) => value !== null),
        );
        rows.set(id, { ...row, userMeta });
        if (notice) compat.notices.record(notice, now);
        return userMeta;
      },
    },
    uploadSessions: unused("uploadSessions"),
    presignedUrls: null,
    jobs: unused("jobs"),
    ttlSeconds: 3600,
    baseUrl: "https://example.test",
    projects: unused("projects"),
    tenancy: memberTenancy(unused("members")),
    extractionQueue: null,
    thumbnailQueue: null,
    verificationQueue: null,
    backfillQueue: null,
    integrityBackfills: unused("integrityBackfills"),
    thumbnails: { generators: { inline: null, container: false }, rows: unused("thumbnails.rows") },
    requestLimits: lazyRequestLimits(),
    storageUsage: { admit: async () => {} } as unknown as Deps["storageUsage"],
    pendingCleanup: { add: async () => {}, list: async () => [], remove: async () => {} },
    blobRefs: Object.setPrototypeOf({
      async reserve() {},
      async findReusable() { return null; },
      /** The sweep, which deletes the keys in time, runs at once here. */
      async giveUp(keys: string[], rowId: string) {
        if (!metadata.assets.has(rowId) && !versions.versions.has(rowId)) for (const key of keys) await deps.storage.delete(key);
      },
    } satisfies Partial<Deps["blobRefs"]>, unused<Deps["blobRefs"]>("blobRefs")),
    anonymousUploadEnabled: false,
    blobStorageEnabled: false,
    siteHostSuffix: undefined,
    siteHosts,
    dns,
    customHostnames,
    siteFallbackOrigin: undefined,
    cache,
    signingSecret: SIGNING_SECRET,
    credentialedOrigins: [],
    archives: createArchiveCache(),
    archiveSettings: NO_ARCHIVE_SETTINGS,
    compat,
    compatApiHost: undefined,
    compatS3: null,
    compatUpstreams: null,
    compatNotice: null,
    sessions: new MemorySessionStore(),
    sessionTtlSeconds: 60,
    internalApiSecret: undefined,
    auth: {},
    containers: unused("containers"),
    extractionStuckThresholdMs: 1000,
    cleanupScheduled: false,
    limits: { subrequestBudget: 700 },
    backfillSettings: { enabled: false, batchSize: 0 },
    originalVersions: { mode: "off", store: unused("originalVersions") },
    usageLedger: unused("usageLedger"),
    deliveryTokens: null,
    compatObjectsHost: undefined,
    compatSignedPathPrefix: null,
    recordAs() { return this; },
    eventLog: unused("eventLog"),
    webhooks: null,
    serviceAuthorizer: new SimpleAuthorizer(),
    ...overrides,
  };
  return {
    app: createApp(deps), deps, metadata, versions, storage, siteHosts, cache, geojson, compat,
    // The overridden instances when a test supplied its own, so a test can
    // always assert against the ones the app actually uses.
    dns: (deps.dns as MemoryDnsResolver),
    customHostnames: (deps.customHostnames as MemoryCustomHostnames),
  };
}

/**
 * A directory where a verified caller is the user whose id is the token's
 * subject, and `members` decides their roles under the built-in policy.
 */
export function memberTenancy(members: MemberStore): Tenancy {
  const scope: TenantScope = {
    workspaces: unused("workspaces"),
    members,
    authorizer: new SimpleAuthorizer(),
    admin: null,
  };
  return withServiceClients({
    enter: async (caller) => ({ user: caller && { id: caller.sub, sub: caller.sub }, scope }),
  }, scope.authorizer);
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const { gunzipSync } = await import("node:zlib");

  test("APP_JS_GZIP is APP_JS gzipped", () => {
    expect(gunzipSync(APP_JS_GZIP).toString()).toBe(APP_JS);
  });
}

// A model of the life of stored originals (ADR-017 §5): random interleavings
// of everything that writes or deletes them, against the real SQL ledger and
// the in-memory object store.
//
// Every store and database call is a point where the scheduler may switch to
// another actor, hold the call back while the clock moves past the grace
// period, fail it before or after it took effect, run it twice, or let it take
// effect after its caller was told it failed. After every step:
//
// - every asset and version row has its bytes, and they hash to its `sha256`;
// - every ledger count equals the number of rows naming the key, and a named
//   blob is `ready` and of the row's own scope;
// - a version row has an asset, and the usage counter equals the rows' sizes.
//
// At the end, with no writer left, no object remains that no row uses.
//
// Three settings (ADR-017, Rollout): blob storage on; turned on and off as the
// sequence runs; and off, with the release before ADR-017 serving at times.
// That release knows no ledger. What it does to its own rows and objects is
// excepted below, by name (`World.excused`, `World.reappeared`).
//
// A failure prints its seed and trace. LIFECYCLE_SEED=<n> replays one seed;
// LIFECYCLE_SEQUENCES=<n> runs that many, starting at LIFECYCLE_FROM.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createSqliteClient, type NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlCompatStore } from "../../adapters/sql/compat";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import {
  SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore, SqlVersionStore,
} from "../../adapters/sql/stores";
import type { FileStorage, PresignedUrlGenerator } from "../asset/repository";
import { deleteAsset } from "../asset/usecase/delete";
import { deleteVersion } from "../asset/usecase/delete-version";
import { completeUploadSession } from "../asset/usecase/complete-upload-session";
import { createUploadSession } from "../asset/usecase/create-upload-session";
import { usageScopesFor } from "../asset/usecase/shared";
import { uploadAsset } from "../asset/usecase/upload";
import { uploadVersion } from "../asset/usecase/upload-version";
import { cleanupExpiredAssets, drainPendingCleanups, SubrequestBudget } from "../cleanup/usecase";
import { objectLayer } from "../compat/layer";
import type { BucketName, CredentialId, ObjectKey } from "../compat/model";
import { resumableUploads, sweepUploads } from "../compat/upload";
import { handleVerificationQueue, verificationMessageForJob, type VerificationMessage } from "../integrity/verification";
import type { KeyValue } from "../kv/port";
import { KeyValueUploadSessionStore } from "../kv/stores";
import type { SqlClient, SqlStatement } from "../sql/port";
import type { Deps } from "../types";
import { BLOB_GRACE_MS, originalKey } from "./model";
import { previousVersion } from "./previous-version.testing";
import { sweepBlobs } from "./usecase";

const HOUR = 3600_000;
/** How long a request may take where `World.outlasts` limits it. */
const REQUEST_LIMIT = 11 * HOUR;
const START = Date.UTC(2026, 0, 1);
const TTL_SECONDS = 6 * 3600;
const BASE = "https://serve.example";
const BUCKET = "media" as BucketName;
const DEMO_SESSION = "0123456789abcdef";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const CONTENTS = ["alpha", "bravo-bravo", "charlie"].map((s) => new TextEncoder().encode(s));

function streamOf(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { if (data.byteLength > 0) c.enqueue(new Uint8Array(data)); c.close(); } });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    chunks.push(value);
  }
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Fault extends Error {}

type Setting = "on" | "toggled" | "previous version";

interface Call {
  actor: string;
  label: string;
  effect: () => Promise<unknown>;
  settle?: { resolve(value: unknown): void; reject(error: unknown): void };
  mutates: boolean;
  /** Not picked until the scheduler has nothing else, or feels like it. */
  held: boolean;
  /** Lands before the clock moves: see `World.jump`. */
  bounded: boolean;
}

const actors = new AsyncLocalStorage<string>();

class World {
  readonly random: () => number;
  readonly trace: string[] = [];
  readonly contents: readonly Uint8Array[];
  readonly demo: number;
  readonly jumps: number;
  readonly actions: readonly Action[];
  private readonly stalls: number;
  readonly store = new MemoryFileStorage();
  readonly calls: Call[] = [];
  readonly queue: VerificationMessage[] = [];
  /** Keys whose bytes an uploader may still replace with others: a single PUT with no declared hash. */
  readonly replaceable = new Set<string>();
  /** Objects written by compat uploads, which guard their writes themselves and may leave some behind. */
  readonly compatWrites = new Set<string>();
  now = START;
  faults = true;
  running = 0;
  broken: Error | undefined;
  /** A write may have changed what `check` looks at. */
  changed = true;
  sweeps = 0;
  spawned = 0;
  blobStorage: boolean;
  /** The release before ADR-017 takes requests. */
  previousServes = false;
  /**
   * Prefixes under which that release may leave objects behind, as it always
   * has: its own uploads whose write failed or whose asset went away, what it
   * deleted while an upload URL was still valid or without finishing, and
   * sessions it created, which no ledger records. On any release, the
   * keys of `excuseUnrecorded`.
   */
  readonly excused = new Set<string>();
  /**
   * Assets deleted while a completion was under way, which then wrote them
   * again without their bytes. With that release on either side there is no
   * reservation that both respect.
   */
  readonly reappeared = new Set<string>();
  private readonly live = new Set<string>();
  private readonly started = new Map<string, number>();
  private readonly gone = new Set<string>();
  readonly previous: ReturnType<typeof previousVersion>;
  readonly deps: Deps;
  readonly presigned: PresignedUrlGenerator;
  readonly unvouched = new Set<string>();

  constructor(seed: number, private readonly sql: SqlClient, readonly setting: Setting, private readonly signal: AbortSignal) {
    this.random = prng(seed);
    this.blobStorage = setting === "on";
    // Every sequence stresses something else: few contents and scopes make
    // uploads meet, many stalls and clock jumps make them meet sweeps.
    this.contents = CONTENTS.slice(0, 1 + Math.floor(this.random() * CONTENTS.length));
    this.demo = this.pick([0, 0, 0.3, 1]);
    this.stalls = this.pick([0.05, 0.15, 0.4]);
    this.jumps = this.pick([0.03, 0.08, 0.2]);
    this.actions = [...ACTIONS.filter((a) => a === upload || a === sweep || this.chance(0.6)), ...EXTRA_ACTIONS[setting]];
    const db = this.database();
    const storage = this.objects();
    const cache = this.keyValue(new MemoryKeyValue({ now: () => this.now }), "kv");
    this.presigned = this.signer();
    this.deps = {
      metadata: new SqlMetadataStore(db),
      versions: new SqlVersionStore(db),
      writes: new SqlAtomicWrites(db),
      recordAs() { return this; },
      jobs: new SqlJobStore(db),
      projects: new SqlProjectStore(db),
      pendingCleanup: new SqlCleanupPendingStore(db),
      limits: { subrequestBudget: 700 },
      blobRefs: new SqlBlobRefStore(db),
      compat: new SqlCompatStore(db),
      storageUsage: new SqlStorageUsageStore(db),
      storage, cache,
      uploadSessions: new KeyValueUploadSessionStore(cache),
      serviceAuthorizer: { check: async () => true },
      siteHosts: {}, siteHostSuffix: undefined, customHostnames: {}, dns: {},
      extractionQueue: null, thumbnailQueue: null, ttlSeconds: TTL_SECONDS, baseUrl: BASE,
      containers: {
        integrityVerifierAvailable: true,
        verifyIntegrity: async ({ objectKey }: { objectKey: string }) => {
          const file = await storage.get(objectKey);
          if (!file) throw new Error(`no object at ${objectKey}`);
          return { sha256: sha256(await readAll(file.body as ReadableStream<Uint8Array>)) };
        },
      },
    } as unknown as Deps;
    Object.defineProperty(this.deps, "blobStorageEnabled", { get: () => this.blobStorage });
    this.previous = previousVersion({ sql: db, storage, sessions: this.deps.uploadSessions, presigned: this.presigned });
  }

  chance(p: number): boolean { return this.random() < p; }
  pick<T>(items: readonly T[]): T { return items[Math.floor(this.random() * items.length)]; }

  // --- the world's calls, each a point of interleaving

  /**
   * Requests of the previous release, and those that create a session it may
   * complete: it does not see that the sweep has taken the reservation. The
   * delays of the two together stay under a day (ADR-017 §7).
   */
  private outlasts(actor: string, hours: number): boolean {
    const limited = actor.startsWith("previous") || (this.setting === "previous version" && actor.startsWith("session"));
    return limited && this.now + hours * HOUR - this.started.get(actor)! > REQUEST_LIMIT;
  }

  private call<T>(label: string, mutates: boolean, effect: () => Promise<T>, bounded = false): Promise<T> {
    const actor = actors.getStore() ?? "?";
    return new Promise<T>((resolve, reject) => {
      this.calls.push({
        actor, label, mutates, effect, bounded,
        settle: { resolve: resolve as (v: unknown) => void, reject },
        held: this.faults && this.chance(this.stalls),
      });
    });
  }

  private database(): SqlClient {
    const label = (s: SqlStatement[]) => s.map(({ sql, args = [] }) => {
      const [, verb, table] = /^\s*(\w+)[\s\S]*?\b(?:INTO|FROM|UPDATE)\s+(\w+)/i.exec(sql) ?? /^\s*(UPDATE)\s+(\w+)/i.exec(sql) ?? [];
      return `${verb ?? "?"} ${table ?? "?"}(${args.filter((a) => typeof a === "string" && a.length < 130).slice(0, 3).join(",")})`;
    }).join("; ");
    const reads = (sql: string) => /^\s*(SELECT|WITH)\b/i.test(sql) && !/\bINSERT\b/i.test(sql);
    return {
      execute: (sql, args) => this.call(`db ${label([{ sql, args }])}`, !reads(sql), async () => {
        const result = await this.sql.execute(sql, args);
        if (sql.includes("INSERT INTO blob_refs") && result.rowsAffected > 0) reserved++;
        return result;
      }),
      batch: (statements) => this.call(`db batch[${label(statements)}]`, true, () => this.sql.batch(statements)),
    };
  }

  private objects(): FileStorage {
    const { store } = this;
    const compat = (key: string) => { if (actors.getStore()?.startsWith("compat")) this.compatWrites.add(key); };
    return {
      put: async (key, body, contentType, size, options) => {
        const data = await readAll(body);
        compat(key);
        return this.call(`store put ${key}`, true, () => store.put(key, streamOf(data), contentType, size, options));
      },
      digest: (body, size) => store.digest(body, size),
      get: (key, range) => this.call(`store get ${key}`, false, () => store.get(key, range)),
      head: (key) => this.call(`store head ${key}`, false, async () => {
        const head = await store.head(key);
        return head && this.unvouched.has(key) ? { ...head, sha256: undefined } : head;
      }),
      delete: (key) => this.call(`store delete ${key}`, true, () => store.delete(key)),
      deleteMany: (keys) => this.call(`store delete ${keys.join(" ")}`, true, () => store.deleteMany(keys)),
      list: (prefix, options) => this.call(`store list ${prefix}`, false, () => store.list(prefix, options)),
    };
  }

  private keyValue(kv: KeyValue, name: string): KeyValue {
    return {
      get: (key) => this.call(`${name} get ${key}`, false, () => kv.get(key)),
      put: (key, value, options) => this.call(`${name} put ${key}`, false, () => kv.put(key, value, options)),
      delete: (key) => this.call(`${name} delete ${key}`, false, () => kv.delete(key)),
    };
  }

  private signer(): PresignedUrlGenerator {
    return {
      generatePutUrl: async (key, _type, seconds) => {
        this.urlExpiry.set(key, this.now + seconds * 1000);
        return { url: key, headers: {} };
      },
      createMultipartUpload: async () => "mp",
      generateUploadPartUrl: async (key) => key,
      completeMultipartUpload: (key) => this.call(`store complete ${key}`, true, async () => {
        const data = this.parts.get(key);
        if (!data) throw new Error("NoSuchUpload");
        this.parts.delete(key);
        await this.store.put(key, streamOf(data), "application/octet-stream", data.byteLength);
      }, true),
      abortMultipartUpload: async () => {},
    };
  }
  readonly parts = new Map<string, Uint8Array>();
  readonly urlExpiry = new Map<string, number>();

  /** What a client writes with a URL it was given. The store checks the expiry when the request starts. */
  async clientPut(key: string, data: Uint8Array): Promise<void> {
    if (this.now >= this.urlExpiry.get(key)!) return;
    await this.call(`client put ${key} ${sha256(data).slice(0, 6)}`, true,
      async () => { await this.store.put(key, streamOf(data), "application/octet-stream", data.byteLength); }, true);
  }

  // --- scheduling

  spawn(name: string, work: () => Promise<unknown>): Promise<void> {
    const actor = `${name}#${++this.spawned}`;
    this.running++;
    this.started.set(actor, this.now);
    this.trace.push(`${actor} starts`);
    return actors.run(actor, async () => {
      try {
        await work();
        this.trace.push(`${actor} ends`);
      } catch (e) {
        this.trace.push(`${actor} fails: ${(e as Error).message.slice(0, 120)}`);
        // An actor may be refused. It may not trip over the model.
        if (e instanceof TypeError || e instanceof ReferenceError) this.broken ??= e;
      } finally {
        this.running--;
      }
    });
  }

  async settle(): Promise<void> {
    this.signal.throwIfAborted();
    // Everything between two calls is microtasks, so one macrotask is enough
    // unless an actor is waiting for something the model does not know about.
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setImmediate(r));
      if (this.calls.some((c) => c.settle) || this.running === 0) return;
    }
    throw new Error(`stuck: ${this.running} actors wait for nothing the model schedules`);
  }

  /**
   * The last trace of an upload that outlived its reservation is the write that
   * gives its key up. If that is lost too, nothing knows of the object.
   */
  private async excuseUnrecorded(label: string): Promise<void> {
    if (!/^db batch\[INSERT blob_refs\(/.test(label)) return;
    for (const [, key] of label.matchAll(/INSERT blob_refs\((assets\/[^,)]+)/g)) {
      const { rows } = await this.sql.execute("SELECT 1 FROM blob_refs WHERE key = ?1", [key]);
      if (rows.length === 0) this.excused.add(key);
    }
  }

  private async perform(call: Call): Promise<void> {
    this.calls.splice(this.calls.indexOf(call), 1);
    const { settle, effect } = call;
    this.changed ||= call.mutates;
    const say = (what: string) => this.trace.push(`${call.actor}: ${call.label}${what}`);
    if (!settle) {
      say(" (late effect)");
      await effect().catch(() => {});
      return;
    }
    const fault = this.faults && this.chance(0.1)
      // The previous release deletes the bytes of a write it believes lost.
      ? this.pick(call.mutates && !call.actor.startsWith("previous") ? ["lost", "answer lost", "twice", "repeated later", "late"] as const : ["lost"] as const)
      : "none";
    // Compat uploads keep their own hold and check their write by reading it
    // back, which a write that lands after its error defeats.
    const late = !(call.actor.startsWith("compat") && call.label.startsWith("db"));
    const later = () => this.calls.push({
      ...call, settle: undefined, held: true,
      // A store finishes, or drops, a write within the day.
      bounded: call.bounded || call.label.startsWith("store put assets/"),
    });
    switch (fault) {
      case "lost":
        say(" LOST");
        await this.excuseUnrecorded(call.label);
        return settle.reject(new Fault("no effect"));
      case "answer lost":
        say(" ANSWER LOST");
        await effect().catch(() => {});
        return settle.reject(new Fault("answer lost"));
      case "late":
        if (!late) return settle.reject(new Fault("no effect"));
        say(" LOST, takes effect later");
        later();
        return settle.reject(new Fault("no answer"));
      case "twice":
      case "repeated later":
      case "none":
        say(fault === "none" ? "" : ` (${fault})`);
        try {
          const value = await effect();
          if (fault === "twice") await effect().catch(() => {});
          if (fault === "repeated later" && late) later();
          settle.resolve(value);
        } catch (e) {
          settle.reject(e);
        }
    }
  }

  async step(): Promise<void> {
    this.now += Math.floor(this.random() * 2000);
    const ready = this.calls.filter((c) => !c.held);
    await this.perform(this.pick(ready.length > 0 && !this.chance(0.04) ? ready : this.calls));
    await this.settle();
  }

  /**
   * Move the clock, past the grace period every other time. Writes the store
   * accepted from a URL, or answered with an error, land first: they cannot
   * outlast the day that `BLOB_GRACE_MS` leaves for them. So do the calls of
   * a request that would outlast its limit.
   */
  async jump(): Promise<void> {
    const hours = this.pick([1, 7, 26, 49]);
    for (let call; (call = this.calls.find((c) => c.bounded || this.outlasts(c.actor, hours))) !== undefined;) {
      await this.perform(call);
      await this.settle();
    }
    this.trace.push(`clock +${hours}h`);
    this.now += hours * HOUR;
  }

  // --- what must hold

  async check(): Promise<void> {
    if (this.broken) throw this.broken;
    if (!this.changed) return;
    this.changed = false;
    const rows = (await this.sql.execute(`
      SELECT id, NULL AS asset_id, filename, blob_key, sha256, integrity, size, 1 AS owned, project_id, session_id FROM assets
      UNION ALL
      SELECT v.id, v.asset_id, v.filename, v.blob_key, v.sha256, v.integrity, v.size, a.id IS NOT NULL, a.project_id, a.session_id
        FROM asset_versions v LEFT JOIN assets a ON a.id = v.asset_id`)).rows;
    const ids = new Set(rows.map((r) => r.id as string));
    for (const id of this.live) if (!ids.has(id)) { this.live.delete(id); this.gone.add(id); }
    for (const id of ids) { this.live.add(id); if (this.gone.has(id) && this.setting === "previous version") this.reappeared.add(id); }
    if (this.setting === "previous version") await this.checkNothingNew();
    const refs = new Map((await this.sql.execute("SELECT * FROM blob_refs")).rows.map((r) => [r.key as string, r]));
    const uses = new Map<string, number>();
    let size = 0;
    for (const row of rows) {
      const name = `${row.asset_id ? "version" : "asset"} ${row.id}`;
      if (this.reappeared.has(row.id as string) || this.reappeared.has(row.asset_id as string)) continue;
      if (!row.owned && this.excused.has(`assets/${row.asset_id}/v/${row.id}/`)) continue;
      if (!row.owned) throw new Error(`${name} has no asset`);
      const key = keyOf(row);
      const head = await this.store.head(key);
      if (!head) throw new Error(`${name} lost its bytes at ${key}`);
      if (row.integrity === "verified" && head.sha256 !== row.sha256 && !this.replaceable.has(key)) {
        throw new Error(`${name} has other bytes than its hash at ${key}`);
      }
      if (row.blob_key) {
        uses.set(key, (uses.get(key) ?? 0) + 1);
        const scope = row.project_id ? "w1" : `_demo_${row.session_id}`;
        if (refs.get(key)?.scope !== scope || !key.startsWith(`blobs/${scope}/`)) throw new Error(`${name} of ${scope} uses ${key}`);
        if (refs.get(key)?.state !== "ready") throw new Error(`${name} uses ${key}, which is ${refs.get(key)?.state ?? "not recorded"}`);
      }
      if (row.project_id === "p1") size += Number(row.size);
    }
    for (const [key, ref] of refs) {
      if (Number(ref.ref_count) !== (uses.get(key) ?? 0)) {
        throw new Error(`${key} counts ${ref.ref_count} references, ${uses.get(key) ?? 0} rows name it`);
      }
    }
    // Two completions, one by each release, count twice, as they always have.
    if (this.setting === "previous version") return;
    const usage = (await this.sql.execute("SELECT total_size FROM storage_usage WHERE scope = 'project:p1'")).rows[0];
    if (Number(usage?.total_size ?? 0) !== size) throw new Error(`usage says ${usage?.total_size}, the rows add up to ${size}`);
  }

  /** With blob storage off, nothing is written that the previous release does not know. */
  private async checkNothingNew(): Promise<void> {
    const { rows } = await this.sql.execute(`SELECT id FROM assets WHERE blob_key IS NOT NULL OR integrity = 'pending'
      UNION ALL SELECT id FROM asset_versions WHERE blob_key IS NOT NULL
      UNION ALL SELECT id FROM jobs WHERE type LIKE 'integrity-%'`);
    const { keys } = await this.store.list("blobs/", { limit: 1 });
    if (rows.length + keys.length > 0) throw new Error(`written with blob storage off: ${[...rows.map((r) => r.id), ...keys].join(", ")}`);
  }

  async checkNothingLeft(): Promise<void> {
    const rows = (await this.sql.execute(`SELECT id, NULL AS asset_id, filename, blob_key FROM assets
      UNION ALL SELECT id, asset_id, filename, blob_key FROM asset_versions`)).rows;
    const used = new Set(rows.map(keyOf));
    const { keys } = await this.store.list("", { limit: 10_000 });
    const excused = [...this.excused, ...[...this.reappeared].map((id) => `assets/${id}/`)];
    const left = keys.filter((k) => !used.has(k) && !this.compatWrites.has(k) && !excused.some((prefix) => k.startsWith(prefix)));
    if (left.length > 0) throw new Error(`nothing uses ${left.join(", ")}`);
    const refs = (await this.sql.execute("SELECT key FROM blob_refs WHERE ref_count = 0")).rows;
    if (refs.length > 0) throw new Error(`the ledger still lists ${refs.map((r) => r.key).join(", ")}`);
  }
}

function keyOf(row: Record<string, unknown>): string {
  return originalKey({
    id: row.id as string, filename: row.filename as string, blobKey: row.blob_key as string | null,
    ...(row.asset_id != null && { assetId: row.asset_id as string }),
  });
}

// --- the actors

type Action = (w: World, sql: SqlClient) => Promise<void> | void;

async function anyAsset(w: World, sql: SqlClient, table = "assets"): Promise<string | null> {
  const { rows } = await sql.execute(`SELECT id FROM ${table} ORDER BY id`);
  return rows.length > 0 ? w.pick(rows).id as string : null;
}

const blobOf = (w: World, projectId: string | null, declared: boolean) =>
  ({ refs: w.deps.blobRefs, scope: declared && w.blobStorage ? (projectId ? "w1" : `_demo_${DEMO_SESSION}`) : null }) as never;

const upload: Action = (w) => {
  const data = w.pick(w.contents);
  const kind = w.pick(["declared", "declared", "declared", "undeclared", "wrong"] as const);
  const projectId = w.chance(w.demo) ? null : "p1";
  void w.spawn(`upload-${kind}`, async () => {
    await uploadAsset(w.deps.writes, w.deps.storage, {
      name: "f.bin", type: "application/octet-stream", body: streamOf(data), size: data.byteLength,
      ...(kind !== "undeclared" && { sha256: kind === "wrong" ? "ab".repeat(32) : sha256(data) }),
    }, TTL_SECONDS, BASE, {
      projectId, sessionId: projectId ? null : DEMO_SESSION, usageScopes: await usageScopesFor(w.deps.projects, projectId),
      access: "unset", blob: blobOf(w, projectId, kind !== "undeclared"),
    });
  });
};

const newVersion: Action = async (w, sql) => {
  const id = await anyAsset(w, sql);
  if (!id) return;
  const data = w.pick(w.contents);
  const declared = w.chance(0.7);
  void w.spawn("version", async () => {
    const asset = await w.deps.metadata.find(id);
    if (!asset) return;
    await uploadVersion(w.deps.metadata, w.deps.writes, w.deps.storage, id, {
      name: "f.bin", body: streamOf(data), size: data.byteLength, ...(declared && { sha256: sha256(data) }),
    }, BASE, {
      usageScopes: await usageScopesFor(w.deps.projects, asset.projectId), blob: blobOf(w, asset.projectId ?? null, declared),
    });
  });
};

const session: Action = (w) => {
  const data = w.pick(w.contents);
  const declared = w.pick(["yes", "yes", "wrong", "no"] as const);
  const multipart = w.chance(0.4);
  const vouched = !multipart && w.chance(0.5);
  const completions = w.pick([0, 1, 1, 2]);
  const again = !multipart && w.chance(0.4);
  const other = w.pick(w.contents);
  const unrecorded = w.setting === "previous version" && w.chance(0.2);
  void w.spawn("session", async () => {
    const created = await createUploadSession(w.deps.uploadSessions, w.presigned, {
      filename: "f.bin", size: data.byteLength, contentEncoding: "identity",
      ...(declared !== "no" && { sha256: declared === "wrong" ? "ab".repeat(32) : sha256(data) }),
      ...(multipart && { partCount: 2 }),
    }, TTL_SECONDS, { projectId: "p1", blobScope: w.blobStorage ? "w1" : null, ...(!unrecorded && { blobRefs: w.deps.blobRefs }) });
    const id = created.uploadId;
    if (unrecorded) w.excused.add(`assets/${id}/`);
    const key = `assets/${id}/f.bin`;
    if (!vouched) w.unvouched.add(key);
    if (multipart) w.parts.set(key, data);
    else await w.clientPut(key, data);
    const complete = async () => {
      const session = await w.deps.uploadSessions.find(id);
      if (!session) return;
      await completeUploadSession(w.deps.uploadSessions, w.deps.writes, w.deps.metadata, w.deps.storage, w.presigned, session, TTL_SECONDS, BASE,
        multipart ? [{ partNumber: 1, etag: "e" }] : undefined, {
          projectId: "p1", usageScopes: ["project:p1", "workspace:w1"], blobRefs: w.deps.blobRefs, blobStorage: w.blobStorage,
          verificationQueue: { send: async (m) => { w.queue.push(m); } },
        });
    };
    for (let i = 0; i < completions; i++) {
      if (w.previousServes && w.chance(0.5)) void w.spawn("previous-complete", () => w.previous.completeSession(id, P1_SCOPES));
      else void w.spawn("complete", complete);
    }
    if (again) {
      // With a declared hash the store takes only the same bytes.
      if (declared === "no") w.replaceable.add(key);
      void w.spawn("client", () => w.clientPut(key, declared === "no" ? other : data));
    }
  });
};

function compatClient(w: World) {
  const service = {
    kind: "service" as const, id: "cred" as CredentialId, grant: { projectId: "p1", bucket: BUCKET, role: "editor" as const }, revokedAt: null,
  };
  const layer = objectLayer(w.deps, service);
  return { layer, uploads: resumableUploads(w.deps, service, layer) };
}

const compatMeta = { contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null };

const compatPut: Action = (w) => {
  const data = w.pick(w.contents);
  const key = w.pick(["k1", "k2"]) as ObjectKey;
  void w.spawn("compat-put", () => compatClient(w).layer.put(BUCKET, key, compatMeta, { stream: streamOf(data), size: data.byteLength }));
};

const compatResumable: Action = (w) => {
  const data = w.pick(w.contents);
  const key = w.pick(["k1", "k2"]) as ObjectKey;
  void w.spawn("compat-resumable", async () => {
    const { uploads } = compatClient(w);
    const begun = await uploads.begin(BUCKET, key, compatMeta);
    if (!begun.ok) return;
    const send = () => uploads.append(begun.value, BUCKET, { start: 0, size: data.byteLength, total: data.byteLength }, streamOf(data), { crc32c: null, md5: null });
    await send().catch(() => send());
  });
};

const compatDelete: Action = (w) => {
  const key = w.pick(["k1", "k2"]) as ObjectKey;
  void w.spawn("compat-delete", () => compatClient(w).layer.delete(BUCKET, key));
};

const removeAsset: Action = async (w, sql) => {
  const id = await anyAsset(w, sql);
  if (!id) return;
  void w.spawn("delete", async () => {
    const asset = await w.deps.metadata.find(id);
    if (!asset) return;
    await deleteAsset(w.deps.writes, w.deps.storage, asset, {
      usageScopes: await usageScopesFor(w.deps.projects, asset.projectId), pendingCleanup: w.deps.pendingCleanup,
    });
  });
};

const removeVersion: Action = async (w, sql) => {
  const id = await anyAsset(w, sql, "asset_versions");
  if (!id) return;
  void w.spawn("delete-version", async () => {
    const version = await w.deps.versions.find(id);
    const asset = version && await w.deps.metadata.find(version.assetId);
    if (!asset) return;
    await deleteVersion(w.deps.versions, w.deps.writes, asset.id, id, {
      storage: w.deps.storage, pendingCleanup: w.deps.pendingCleanup, usageScopes: await usageScopesFor(w.deps.projects, asset.projectId),
    });
  });
};

const P1_SCOPES = ["project:p1", "workspace:w1"];

const previousUpload: Action = (w) => {
  if (!w.previousServes) return;
  const [id, data] = [crypto.randomUUID().slice(0, 16), w.pick(w.contents)];
  w.excused.add(`assets/${id}/`);
  void w.spawn("previous-upload", () => w.previous.upload(id, { data, projectId: "p1", usageScopes: P1_SCOPES }));
};

const previousNewVersion: Action = async (w, sql) => {
  const assetId = w.previousServes ? await anyAsset(w, sql) : null;
  if (!assetId) return;
  const [id, data] = [crypto.randomUUID().slice(0, 16), w.pick(w.contents)];
  w.excused.add(`assets/${assetId}/v/${id}/`);
  void w.spawn("previous-version", () => w.previous.uploadVersion(assetId, id, { data, projectId: "p1", usageScopes: P1_SCOPES }));
};

const previousDelete: Action = async (w, sql) => {
  const id = w.previousServes ? await anyAsset(w, sql) : null;
  if (!id) return;
  const size = Number((await sql.execute("SELECT size FROM assets WHERE id = ?1", [id])).rows[0].size);
  void w.spawn("previous-delete", async () => {
    await w.previous.deleteAsset(id, size, P1_SCOPES);
  });
  w.excused.add(`assets/${id}/`);
};

const previousDeleteVersion: Action = async (w, sql) => {
  if (!w.previousServes) return;
  const { rows } = await sql.execute("SELECT id, asset_id FROM asset_versions ORDER BY id");
  if (rows.length === 0) return;
  const { id, asset_id: assetId } = w.pick(rows) as { id: string; asset_id: string };
  w.excused.add(`assets/${assetId}/v/${id}/`);
  void w.spawn("previous-delete-version", () => w.previous.deleteVersion(assetId, id));
};

const flip: Action = (w) => {
  if (w.setting === "toggled") w.blobStorage = !w.blobStorage;
  else w.previousServes = !w.previousServes;
  w.trace.push(w.setting === "toggled" ? `blob storage ${w.blobStorage ? "on" : "off"}` : `previous version ${w.previousServes ? "serves" : "is gone"}`);
};

const extend: Action = async (w, sql) => {
  const { rows } = await sql.execute("SELECT id FROM assets WHERE expires_at > 0 ORDER BY id");
  if (rows.length === 0) return;
  const id = w.pick(rows).id as string;
  void w.spawn("extend", () => w.deps.metadata.update(id, { expiresAt: Date.now() + 48 * HOUR }));
};

async function cron(w: World): Promise<void> {
  const { metadata, storage, jobs, versions, pendingCleanup, blobRefs, cache } = w.deps;
  const budget = new SubrequestBudget(700);
  await cleanupExpiredAssets(metadata, storage, jobs, w.deps, { versions, budget });
  await sweepUploads(w.deps, Date.now());
  await drainPendingCleanups(storage, pendingCleanup, budget);
  await sweepBlobs({ blobRefs, storage, cache }, budget);
}

const sweep: Action = (w) => {
  if (w.sweeps >= 3) return;
  w.sweeps++;
  void w.spawn("cron", () => (w.chance(0.5)
    ? sweepBlobs({ blobRefs: w.deps.blobRefs, storage: w.deps.storage, cache: w.deps.cache }, new SubrequestBudget(700))
    : cron(w)).then(() => {}).finally(() => { w.sweeps--; }));
};

function deliver(w: World, body: VerificationMessage): Promise<void> {
  return w.spawn("verify", () => handleVerificationQueue(
    [{ body, attempts: 1, ack: () => {}, retry: () => { w.queue.push(body); } }] as never, w.deps));
}

/** The queue delivers at least once: a message may come back after it was handled. */
const verify: Action = (w) => {
  if (w.queue.length === 0) return;
  const at = Math.floor(w.random() * w.queue.length);
  const message = w.queue[at];
  if (w.chance(0.8)) w.queue.splice(at, 1);
  void deliver(w, message);
};

const ACTIONS: readonly Action[] = [
  upload, upload, upload, newVersion, newVersion, session, session, session, compatPut, compatResumable, compatDelete,
  removeAsset, removeAsset, removeVersion, extend, sweep, sweep, sweep, verify, verify, verify,
];

const EXTRA_ACTIONS: Record<Setting, readonly Action[]> = {
  on: [],
  toggled: [flip, flip],
  "previous version": [flip, flip, previousUpload, previousNewVersion, previousNewVersion, previousDelete, previousDeleteVersion],
};

// --- one sequence

const STEPS = 140;
let database: NodeSqlClient;
let reserved = 0;
let tables: string[];

async function reset(): Promise<void> {
  await database.batch(tables.map((t) => ({ sql: `DELETE FROM ${t}` })));
  await new SqlProjectStore(database).save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "w1" });
  await new SqlCompatStore(database).insertBucket({ name: BUCKET, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  await storeCredentials(new SqlCompatStore(database), ["cred"]);
}

/** Run a sequence to its end. Returns what broke, or null. */
async function run(seed: number, setting: Setting, signal: AbortSignal): Promise<{ error: Error; trace: string[] } | null> {
  await reset();
  const w = new World(seed, database, setting, signal);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => w.now);
  const uuids = vi.spyOn(crypto, "randomUUID").mockImplementation(() =>
    Array.from({ length: 32 }, (_, i) => (i === 8 || i === 12 || i === 16 || i === 20 ? "-" : "") + Math.floor(w.random() * 16).toString(16)).join("") as never);
  // The platform's digest runs on a thread; the model needs it in turn.
  const digest = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_algorithm, data) =>
    new Uint8Array(createHash("sha256").update(data as Uint8Array).digest()).buffer);
  try {
    for (let i = 0; i < STEPS; i++) {
      if (w.running < 7 && (w.calls.length === 0 || w.chance(0.2))) await w.pick(w.actions)(w, database);
      else if (w.chance(w.jumps)) {
        await w.jump();
        if (w.chance(0.7)) await sweep(w, database);
      }
      await w.settle();
      if (w.calls.length > 0) await w.step();
      await w.check();
    }
    w.trace.push("no more faults or new work");
    w.faults = false;
    await finish(w);
    return null;
  } catch (e) {
    return { error: e as Error, trace: w.trace };
  } finally {
    clock.mockRestore();
    uuids.mockRestore();
    digest.mockRestore();
  }
}

async function drain(w: World): Promise<void> {
  await w.settle();
  while (w.calls.length > 0) {
    await w.step();
    await w.check();
  }
}

async function finish(w: World): Promise<void> {
  await drain(w);
  const { rows } = await database.execute("SELECT id FROM jobs WHERE type = 'integrity-verification' AND status <> 'completed' ORDER BY id");
  for (const { id } of rows) {
    const message = await verificationMessageForJob((await new SqlJobStore(database).find(id as string))!, new SqlMetadataStore(database));
    if (message) w.queue.push(message);
  }
  for (const message of w.queue.splice(0)) void deliver(w, message);
  await drain(w);
  for (let day = 0; day < 10; day++) {
    w.now += BLOB_GRACE_MS + HOUR;
    void w.spawn("cron", () => cron(w));
    await drain(w);
  }
  await w.checkNothingLeft();
}

beforeAll(async () => {
  database = createSqliteClient();
  // The database reads the model's clock too, which `run` puts behind `Date.now`.
  database["db"].function("unixepoch", () => Math.floor(Date.now() / 1000));
  tables = (await database.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\'"))
    .rows.map((r) => r.name as string);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

const only = process.env.LIFECYCLE_SEED;
const from = Number(only ?? process.env.LIFECYCLE_FROM ?? 1);
const count = only ? 1 : Number(process.env.LIFECYCLE_SEQUENCES ?? 60);

// A test that times out is not stopped by the runner. It would go on writing to
// the shared database, so it stops itself and the next one waits for that.
let last: ReturnType<typeof run> = Promise.resolve(null);

test.for<Setting>(["on", "toggled", "previous version"])(`%s: ${count} interleavings from seed ${from} lose no bytes and leave none behind`, { timeout: Math.max(120_000, count * 2000) }, async (setting, { signal }) => {
  await last;
  reserved = 0;
  for (let seed = from; seed < from + count; seed++) {
    const broken = await (last = run(seed, setting, signal));
    if (broken) {
      expect.fail(`seed ${seed}: ${broken.error.message}\n${broken.trace.map((line, i) => `${String(i).padStart(4)} ${line}`).join("\n")}`);
    }
  }
  // Without uploads there is nothing to lose.
  if (!only) expect(reserved).toBeGreaterThan(count);
});

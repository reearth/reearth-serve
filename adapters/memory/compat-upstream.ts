import {
  type ImportAttempt, type ImportCheck, type ImportSettlement, type ImportStep, type ImportStore, type Tombstone, type TombstoneStore,
} from "../../core/compat/import-store";
import { placeOf } from "../../core/compat/mount-rule";
import { buried, hiding } from "../../core/compat/tombstones";
import type { BucketName, CompatBucket, ObjectKey } from "../../core/compat/model";
import type { NewNotice, Notice, NoticeOutcome, NoticeSettlement, NoticeStore } from "../../core/compat/notice-store";
import type { BindingKey, ClaimToken } from "../../core/compat/repository";

const idOf = (bucket: string, key: string) => `${bucket}\0${key}`;

export class MemoryTombstoneStore implements TombstoneStore {
  readonly rows = new Map<string, { bucket: string; deletedAt: number }>();

  constructor(
    private readonly binding: (bucket: string, key: string) => { assetId: string | null } | undefined,
    private readonly buckets: ReadonlyMap<string, CompatBucket>,
  ) {}

  async addIfUnbound({ name, mount, upstream }: CompatBucket, key: ObjectKey, folderAsset: string | null, now: number): Promise<boolean> {
    const place = placeOf(mount, key);
    if (this.binding(name, key) || this.hides(name, hiding(mount, key))) return false;
    if (upstream === null || this.buckets.get(name)?.upstream !== upstream) return false;
    const folder = place && this.binding(name, place.folder);
    if (folder ? folder.assetId === null || folder.assetId !== folderAsset : folderAsset !== null) return false;
    await this.add(name, buried(mount, key), now);
    return true;
  }
  bury(bucket: string, { scope, key }: Tombstone, now: number): void {
    const id = `${idOf(bucket, key)}\0${scope}`;
    if (!this.rows.has(id)) this.rows.set(id, { bucket, deletedAt: now });
  }
  hides(bucket: string, tombstones: Tombstone[]): boolean {
    return tombstones.some(({ scope, key }) => this.rows.has(`${idOf(bucket, key)}\0${scope}`));
  }
  async add(bucket: BucketName, tombstones: Tombstone[], now: number): Promise<void> {
    for (const t of tombstones) this.bury(bucket, t, now);
  }
  async covers(bucket: BucketName, tombstones: Tombstone[]): Promise<boolean> {
    return this.hides(bucket, tombstones);
  }
  async buried(bucket: BucketName, keys: ObjectKey[]): Promise<Set<ObjectKey>> {
    return new Set(keys.filter((key) => this.hides(bucket, [{ scope: "object", key }])));
  }
}

type StepRow = ImportStep & { abandoned: string | null; nextAt: number; updatedAt: number };

export class MemoryImportStore implements ImportStore {
  readonly rows = new Map<string, StepRow>();
  private readonly turns = new Map<string, number>();

  constructor(
    private readonly fill: (bucket: string, key: BindingKey, token: ClaimToken, assetId: string) => boolean,
    private readonly upstreamOf: (bucket: string) => string | null | undefined,
    private readonly tombstones: MemoryTombstoneStore,
  ) {}

  private held({ bucket, key, assetId }: ImportAttempt): StepRow | null {
    const row = this.rows.get(idOf(bucket, key));
    return row?.state === "running" && row.assetId === assetId ? row : null;
  }

  async enqueue(bucket: BucketName, keys: ObjectKey[], now: number, retry: boolean): Promise<void> {
    if (this.upstreamOf(bucket) === undefined) return;
    for (const key of keys) {
      const row = this.rows.get(idOf(bucket, key));
      if (row && !(retry && (row.state === "failed" || row.state === "skipped"))) continue;
      this.rows.set(idOf(bucket, key), {
        bucket, key, state: "queued", attempts: 0, error: null, assetId: null, abandoned: row?.abandoned ?? null, verifiedBy: null, nextAt: now, updatedAt: now,
      });
    }
  }
  async claim(now: number, until: number, assetId: string) {
    const [row] = [...this.rows.values()]
      .filter((r) => (r.state === "queued" || r.state === "running") && r.nextAt <= now)
      .sort((a, b) => (this.turns.get(a.bucket) ?? 0) - (this.turns.get(b.bucket) ?? 0)
        || (a.bucket === b.bucket ? a.nextAt - b.nextAt : 0) || (idOf(a.bucket, a.key) < idOf(b.bucket, b.key) ? -1 : 1));
    if (!row) return null;
    this.turns.set(row.bucket, Math.max(now, Math.max(0, ...this.turns.values()) + 1));
    const abandoned = row.abandoned ?? row.assetId;
    Object.assign(row, { state: "running", attempts: row.attempts + 1, nextAt: until, assetId, abandoned, updatedAt: now });
    return { attempt: { bucket: row.bucket, key: row.key, attempts: row.attempts, assetId }, abandoned };
  }
  async removed(attempt: ImportAttempt): Promise<boolean> {
    const row = this.held(attempt);
    if (row) row.abandoned = null;
    return row !== null;
  }
  async renew(attempt: ImportAttempt, until: number): Promise<boolean> {
    const row = this.held(attempt);
    if (row) row.nextAt = until;
    return row !== null;
  }
  async bind(
    attempt: ImportAttempt, hold: { key: BindingKey; token: ClaimToken },
    { upstream, unless, verifiedBy, now }: { upstream: string; unless: Tombstone[]; verifiedBy: ImportCheck; now: number },
  ): Promise<boolean> {
    const row = this.held(attempt);
    if (!row || this.upstreamOf(attempt.bucket) !== upstream || this.tombstones.hides(attempt.bucket, unless)) return false;
    if (!this.fill(attempt.bucket, hold.key, hold.token, attempt.assetId)) return false;
    Object.assign(row, { state: "done", error: null, verifiedBy, updatedAt: now });
    return true;
  }
  async settle(attempt: ImportAttempt, settlement: ImportSettlement, now: number): Promise<boolean> {
    const row = this.held(attempt);
    if (!row) return false;
    const nextAt = settlement.state === "queued" ? settlement.nextAt : now;
    Object.assign(row, { state: settlement.state, error: settlement.error, nextAt, assetId: null, updatedAt: now });
    return true;
  }
  async stateOf(bucket: BucketName, key: ObjectKey) {
    return this.rows.get(idOf(bucket, key))?.state ?? null;
  }
  async importedAs(bucket: BucketName, key: ObjectKey, assetId: string): Promise<boolean> {
    const row = this.rows.get(idOf(bucket, key));
    return row?.state === "done" && row.assetId === assetId;
  }
  async summary(bucket: BucketName, failures: number) {
    const rows = [...this.rows.values()].filter((r) => r.bucket === bucket);
    const counts = { queued: 0, running: 0, done: 0, skipped: 0, failed: 0 };
    for (const r of rows) counts[r.state]++;
    const failed = rows.filter((r) => r.state === "failed").sort((a, b) => b.updatedAt - a.updatedAt || (a.key < b.key ? -1 : 1));
    return { counts, failures: failed.slice(0, failures).map(({ key, error, attempts, updatedAt }) => ({ key, error, attempts, updatedAt })) };
  }
}

type NoticeRow = Notice & { state: Exclude<NoticeSettlement["state"], "waiting">; outcome: NoticeOutcome | null; error: string | null; nextAt: number };

export class MemoryNoticeStore implements NoticeStore {
  readonly rows = new Map<string, NoticeRow>();

  record(notice: NewNotice, now: number): void {
    const row = this.rows.get(notice.objectRef);
    if (row?.state === "dropped") Object.assign(row, { state: "pending", attempts: 0, error: null, nextAt: now });
    if (row) return;
    this.rows.set(notice.objectRef, {
      ...notice, messageId: crypto.randomUUID(), attempts: 0, createdAt: now, state: "pending", outcome: null, error: null, nextAt: now,
    });
  }
  async add(notice: NewNotice, now: number): Promise<void> {
    this.record(notice, now);
  }
  async claim(now: number, until: number): Promise<Notice | null> {
    const [row] = [...this.rows.values()].filter((r) => r.state === "pending" && r.nextAt <= now)
      .sort((a, b) => a.nextAt - b.nextAt || (a.objectRef < b.objectRef ? -1 : 1));
    if (!row) return null;
    row.attempts++;
    row.nextAt = until;
    const { objectRef, assetId, bucket, key, messageId, attempts, createdAt } = row;
    return { objectRef, assetId, bucket, key, messageId, attempts, createdAt };
  }
  async settle(notice: Notice, settlement: NoticeSettlement, now: number): Promise<boolean> {
    const row = this.rows.get(notice.objectRef);
    if (row?.state !== "pending" || row.attempts !== notice.attempts) return false;
    Object.assign(row, {
      state: settlement.state === "waiting" ? "pending" : settlement.state, attempts: settlement.state === "waiting" ? 0 : row.attempts,
      outcome: settlement.state === "sent" ? settlement.outcome : null,
      error: settlement.state === "sent" ? null : settlement.error, nextAt: "nextAt" in settlement ? settlement.nextAt : now,
    });
    return true;
  }
}

export function dropRowsOf(names: ReadonlySet<string>, ...tables: Map<string, { bucket: string }>[]): void {
  for (const table of tables) for (const [id, row] of table) if (names.has(row.bucket)) table.delete(id);
}

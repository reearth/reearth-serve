import type { FileStorage, PresignedUrlGenerator } from "../core/asset/repository";
import type { KeyValue } from "../core/kv/port";
import type { JobQueue } from "../core/queue/port";
import { waiting } from "../core/request-log/times";
import type { SqlClient } from "../core/sql/port";

export const measuredSql = (sql: SqlClient): SqlClient => ({
  execute: (...args) => waiting("db", () => sql.execute(...args)),
  batch: (statements) => (statements.length === 0 ? sql.batch(statements) : waiting("db", () => sql.batch(statements))),
});

export const measuredKeyValue = (kv: KeyValue): KeyValue => ({
  get: (key) => waiting("kv", () => kv.get(key)),
  put: (...args) => waiting("kv", () => kv.put(...args)),
  delete: (key) => waiting("kv", () => kv.delete(key)),
});

/** A `put` lasts as long as its body takes to arrive from the client. `digest` stores nothing, so it is no call. */
export const measuredStorage = (storage: FileStorage): FileStorage => ({
  put: (...args) => waiting("store", () => storage.put(...args)),
  digest: (...args) => storage.digest(...args),
  get: (...args) => waiting("store", () => storage.get(...args)),
  head: (key) => waiting("store", () => storage.head(key)),
  delete: (key) => waiting("store", () => storage.delete(key)),
  deleteMany: storage.deleteMany && ((keys) => waiting("store", () => storage.deleteMany!(keys))),
  list: (...args) => waiting("store", () => storage.list(...args)),
});

/** A signature is computed here, so only the calls that reach the object store count. */
export const measuredUploads = (urls: PresignedUrlGenerator): PresignedUrlGenerator => ({
  generatePutUrl: (...args) => urls.generatePutUrl(...args),
  generateUploadPartUrl: (...args) => urls.generateUploadPartUrl(...args),
  createMultipartUpload: (...args) => waiting("store", () => urls.createMultipartUpload(...args)),
  completeMultipartUpload: (...args) => waiting("store", () => urls.completeMultipartUpload(...args)),
  abortMultipartUpload: (...args) => waiting("store", () => urls.abortMultipartUpload(...args)),
});

export const measuredQueue = <T>(queue: JobQueue<T>): JobQueue<T> => ({
  send: (...args) => waiting("queue", () => queue.send(...args)),
});

/** The ports of a composition root, counted when requests are logged and untouched when they are not. */
export interface Ports {
  sql(client: SqlClient): SqlClient;
  keyValue(kv: KeyValue): KeyValue;
  storage(storage: FileStorage): FileStorage;
  uploads(urls: PresignedUrlGenerator): PresignedUrlGenerator;
  queue<T>(queue: JobQueue<T>): JobQueue<T>;
}

const MEASURED: Ports = { sql: measuredSql, keyValue: measuredKeyValue, storage: measuredStorage, uploads: measuredUploads, queue: measuredQueue };
const same = <T>(port: T): T => port;
const UNTOUCHED: Ports = { sql: same, keyValue: same, storage: same, uploads: same, queue: same };

export const portsFor = (requestLog: boolean): Ports => (requestLog ? MEASURED : UNTOUCHED);

import type { Deps } from "../types";
import { QuotaExceeded } from "../usage/quota";
import type { ServicePrincipal } from "../auth/types";
import { deleteAsset } from "../asset/usecase/delete";
import { assetPrefix, generateId } from "../asset/usecase/shared";
import type { SubrequestBudget } from "../cleanup/usecase";
import { siteHostDepsFrom } from "../site/handler";
import { importAccess, upstreamOf } from "./fallback";
import { createHasher } from "./hash";
import type { ImportAttempt, ImportCheck, ImportSettlement } from "./import-store";
import { HOLD_STALE_MS, objectLayer, scopesOf, type ObjectLayerDeps } from "./layer";
import { placeOf } from "./mount-rule";
import { resolveKey } from "./mounts";
import type { CompatBucket, ObjectAccess, SizedBody } from "./model";
import { hiding } from "./tombstones";
import type { Upstream, UpstreamObject } from "./upstream";
import { hashesOnceRead, verifiedStream, type VerifiedStream } from "./verified";

export type ImportDeps = ObjectLayerDeps;

export const MAX_IMPORT_ATTEMPTS = 8;
export const IMPORTS_PER_PASS = 15;
/** Database, storage and upstream requests of one step that ends in a copy, rounded up. */
export const IMPORT_COST = 45;
/** Those of removing what an attempt wrote. */
const RECLAIM_COST = 12;
const PASS_MS = 5 * 60 * 1000;
/** An upstream that keeps sending, but this slowly, would hold up every other import. */
const COPY_MS = 30 * 60 * 1000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;

type Outcome = { state: "done"; bytes: number } | { state: "retry" | "skipped" | "failed"; error: string };

export type ImportPass = {
  done: number; skipped: number; failed: number; retried: number;
  /** Steps whose outcome is unknown. */
  interrupted: number;
  bytes: number;
};

export function retryDelay(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
}

/**
 * Copy a few queued objects from their buckets' upstreams (ADR-019 section
 * 7). A pass starts no further step once it has read a quarter of the largest
 * object it may read, since what bounds a pass is the time its hashes take.
 *
 * A step that threw may have bound its object all the same, as when the
 * database's answer was lost. It is left as a dead holder's is: if it is done
 * nobody claims it again, and if it is not, the claim that takes it over makes
 * a late bind impossible before anything it wrote is removed.
 */
export async function runImports(deps: ImportDeps, budget: SubrequestBudget, now: () => number = Date.now): Promise<ImportPass> {
  const pass: ImportPass = { done: 0, skipped: 0, failed: 0, retried: 0, interrupted: 0, bytes: 0 };
  const { compatUpstreams: upstreams, compat } = deps;
  if (!upstreams) return pass;
  const started = now();
  for (let steps = 0; steps < IMPORTS_PER_PASS; steps++) {
    if (!budget.canAfford(IMPORT_COST) || pass.bytes * 4 >= upstreams.maxImportBytes || now() - started >= PASS_MS) break;
    budget.charge(IMPORT_COST);
    const claimed = await compat.imports.claim(now(), now() + HOLD_STALE_MS, generateId());
    if (!claimed) break;
    const { attempt, abandoned } = claimed;
    try {
      if (abandoned) {
        budget.charge(RECLAIM_COST);
        const failure = await reclaim(deps, abandoned).then(() => null, (e: unknown) => ({ e }));
        if (failure && attempt.attempts <= MAX_IMPORT_ATTEMPTS) throw failure.e;
        if (failure) {
          // The step keeps naming the asset, for whoever queues the key again.
          console.error(`compat: what an import into ${attempt.bucket} left (asset ${abandoned}) could not be removed:`, failure.e);
          await compat.imports.settle(attempt, { state: "failed", error: "interrupted" }, now());
          pass.failed++;
          continue;
        }
        if (!await compat.imports.removed(attempt)) {
          pass.interrupted++;
          continue;
        }
      }
      const outcome = await runStep(deps, attempt, upstreams.maxImportBytes, now);
      if (outcome.state === "done") {
        pass.done++;
        pass.bytes += outcome.bytes;
        continue;
      }
      budget.charge(RECLAIM_COST);
      // The bytes go first: settling forgets the asset they were written under.
      await reclaim(deps, attempt.assetId);
      const settlement = settlementOf(outcome, attempt, now());
      await compat.imports.settle(attempt, settlement, now());
      pass[settlement.state === "queued" ? "retried" : settlement.state]++;
    } catch (e) {
      console.error(`compat: import into ${attempt.bucket} was interrupted (assets ${[abandoned, attempt.assetId].filter(Boolean).join(", ")}):`, e);
      pass.interrupted++;
    }
  }
  return pass;
}

function settlementOf({ state, error }: Exclude<Outcome, { state: "done" }>, { attempts }: ImportAttempt, now: number): ImportSettlement {
  if (state !== "retry") return { state, error };
  return attempts >= MAX_IMPORT_ATTEMPTS ? { state: "failed", error } : { state: "queued", error, nextAt: now + retryDelay(attempts) };
}

const upstreamError = ({ reason, status }: { reason: string; status?: number }) => `upstream_${reason}${status === undefined ? "" : `_${status}`}`;

/** Drop what an attempt that bound nothing may have written: its asset when the row was made, or loose bytes. */
async function reclaim(deps: ImportDeps, assetId: string): Promise<void> {
  const asset = await deps.metadata.find(assetId);
  if (!asset) return deps.pendingCleanup.add(assetPrefix(assetId));
  const project = asset.projectId ? await deps.projects.find(asset.projectId) : null;
  await deleteAsset(deps.writes, deps.storage, asset, {
    usageScopes: project ? scopesOf(project) : [], pendingCleanup: deps.pendingCleanup, siteHosts: siteHostDepsFrom(deps),
  });
}

async function runStep(deps: ImportDeps, attempt: ImportAttempt, maxBytes: number, now: () => number): Promise<Outcome> {
  const { compat } = deps;
  const since = now();
  // Only a step whose holder died can be claimed this often without having failed itself.
  if (attempt.attempts > MAX_IMPORT_ATTEMPTS) return { state: "failed", error: "interrupted" };
  const bucket = await compat.findBucket(attempt.bucket);
  if (!bucket) return { state: "failed", error: "no_such_bucket" };
  const upstream = upstreamOf(deps, bucket);
  if (upstream === "off" || bucket.upstream === null) return { state: "skipped", error: "no_upstream" };
  if (upstream === "missing") return { state: "failed", error: "unknown_profile" };
  if (placeOf(bucket.mount, attempt.key)?.name === "") return { state: "failed", error: "folder_key" };
  if (await compat.tombstones.covers(bucket.name, hiding(bucket.mount, attempt.key))) return { state: "skipped", error: "deleted" };
  const taken = await resolveKey(deps, bucket, attempt.key);
  if (!taken.ok || taken.value) return { state: "skipped", error: "exists" };
  const access = await importAccess(deps, bucket, attempt.key);
  if (access === "archive") return { state: "skipped", error: "archive" };
  if (access === "held") return { state: "retry", error: "busy" };

  const head = await upstream.head(attempt.key);
  if (!head.ok) return { state: "retry", error: upstreamError(head) };
  if (!head.value) return { state: "failed", error: "missing" };
  if (head.value.size > maxBytes) return { state: "failed", error: "too_large" };
  if (!await hasRoom(deps, bucket, head.value.size)) return NO_ROOM;
  return copy(deps, bucket, bucket.upstream, upstream, attempt, head.value, access, since, now);
}

const NO_ROOM: Outcome = { state: "retry", error: "storage_quota" };

async function hasRoom({ projects, storageUsage }: ImportDeps, { projectId }: CompatBucket, size: number): Promise<boolean> {
  const project = await projects.find(projectId);
  if (!project) return true;
  try {
    await storageUsage.admit(scopesOf(project), size);
    return true;
  } catch (e) {
    if (e instanceof QuotaExceeded) return false;
    throw e;
  }
}

async function copy(
  deps: ImportDeps, bucket: CompatBucket, profile: string, upstream: Upstream, attempt: ImportAttempt, object: UpstreamObject,
  access: ObjectAccess, since: number, now: () => number,
): Promise<Outcome> {
  const read = await upstream.read(attempt.key, object, null);
  if (!read.ok) return { state: "retry", error: upstreamError(read) };
  const tooSlow = () => now() - since >= COPY_MS;
  const { body, refusal, ended, verifiedBy } = await checked(read.value, object);
  try {
    // No credential asked for this write, so its events name the system.
    const layer = objectLayer({ ...deps, recordAs: () => deps }, importerOf(bucket), now);
    const { contentType, contentEncoding, userMeta } = object;
    const put = await layer.importObject(bucket.name, attempt.key, { contentType, contentEncoding, userMeta, access }, body, {
      attempt, upstream: profile, verifiedBy, since,
      heartbeat: async () => !tooSlow() && deps.compat.imports.renew(attempt, now() + HOLD_STALE_MS),
      async stillFits() {
        const current = await deps.compat.findBucket(bucket.name);
        return current !== null && await importAccess(deps, current, attempt.key) === access;
      },
    });
    if (put.ok) return { state: "done", bytes: object.size };
    await body.stream.cancel().catch(() => undefined);
    if (put.error.code === "busy") return { state: "retry", error: tooSlow() ? "too_slow" : "busy" };
    return put.error.code === "conflict" ? { state: "skipped", error: "exists" } : { state: "failed", error: put.error.code };
  } catch (e) {
    await body.stream.cancel().catch(() => undefined);
    if (refusal() !== null) return { state: "retry", error: "bad_digest" };
    if (e instanceof QuotaExceeded) return NO_ROOM;
    if (ended()) throw e;
    // Nothing is bound before its last byte, so this one was not.
    console.error(`compat: the copy into ${bucket.name} was cut short:`, e);
    return { state: "retry", error: "cut_short" };
  }
}

/** The bytes as they arrive, which fail at the end unless every hash the upstream declared is theirs. */
async function checked(
  source: ReadableStream<Uint8Array>, { size, md5, crc32c }: UpstreamObject,
): Promise<{ body: SizedBody; refusal: VerifiedStream<"bad_digest">["refusal"]; ended(): boolean; verifiedBy: ImportCheck }> {
  const hasher = createHasher();
  let ended = false;
  const { stream, refusal } = await verifiedStream<"bad_digest">(source, size, {
    update: (bytes) => hasher.update(bytes),
    finish() {
      ended = true;
      const actual = hasher.digest();
      const wrong = (md5 !== null && md5.some((byte, i) => byte !== actual.md5[i])) || (crc32c !== null && crc32c !== actual.crc32c);
      return wrong ? "bad_digest" : null;
    },
  });
  return { body: { stream, size, hashes: hashesOnceRead(hasher) }, refusal, ended: () => ended, verifiedBy: md5 ? "md5" : crc32c !== null ? "crc32c" : "size" };
}

/** Serve itself, writing with the rights of a credential for this bucket and no more. */
function importerOf({ projectId, name }: CompatBucket): ServicePrincipal {
  return { kind: "service", id: "compat-import", grant: { projectId, bucket: name, role: "editor" }, revokedAt: null };
}

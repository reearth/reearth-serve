import type { AssetMetadata, AssetVersion } from "../asset/model";
import { isOriginal } from "../asset/usecase/shared";
import { originalKey } from "../blob/model";
import type { Refusal } from "../errors";
import type { LimitRule } from "../limits/port";
import { takeAll } from "../limits/usecase";
import type { ContextDeps } from "../types";
import { planByBytes, planThumbnails, type Refusal as PlanRefusal } from "./plan";
import type { ThumbnailGenerators, ThumbnailTarget } from "./port";

/** Enough for one generation to finish, so requests rarely overlap unless the first is still being retried, and short enough to try again by hand. */
export const VERSION_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * In each window of an hour, which opens with a first request, so the end of one
 * window and the start of the next can hold twice as many. About one a minute:
 * enough to repair a gallery by hand, and about an hour of one container if
 * every source is large and none has to be retried. An upload starts the same work without a limit, so
 * this only has to stop repetition from being cheaper.
 */
export const OWNER_HOURLY_CAP = 60;
const HOUR_MS = 60 * 60 * 1000;

/** Enough to pass the EXIF and ICC segments of most JPEGs; every other format keeps its size in the first 30 bytes. */
const HEADER_BYTES = 256 * 1024;

export type RegenerateDeps = Pick<ContextDeps, "storage" | "thumbnailQueue" | "thumbnails" | "requestLimits">;

export type RegenerateResult =
  | { ok: true; target: ThumbnailTarget; requestedAt: number }
  | (Refusal & { code: "source_missing" | "thumbnail_unsupported" | "thumbnails_unavailable" | "thumbnail_queue_unavailable" })
  | (Refusal & { code: "rate_limited"; retryAfterSeconds: number });

/** The caller has authorized `update_asset`; `version` is null only for a first upload without a version 0. */
export async function regenerateThumbnails(
  deps: RegenerateDeps,
  asset: AssetMetadata,
  version: AssetVersion | null,
  now: number = Date.now(),
): Promise<RegenerateResult> {
  const { storage, thumbnailQueue: queue, thumbnails: { generators }, requestLimits } = deps;
  const row = version ?? asset;

  const byRow = planThumbnails(row, generators);
  if (byRow.engine === null) return refused(byRow);
  if (!queue) return { ok: false, code: "thumbnails_unavailable", detail: "Thumbnail generation is not available on this server" };

  const target: ThumbnailTarget = { assetId: asset.id, ...(version && !isOriginal(version) && { versionId: version.id }) };
  // Before the source is read, so that a request over a limit costs no read.
  const taken = await takeAll(requestLimits, limitRules(asset, target), now);
  if (!taken.ok) {
    return {
      ok: false, code: "rate_limited", retryAfterSeconds: taken.retryAfterSeconds,
      detail: "Too many thumbnail requests; wait for Retry-After",
    };
  }
  // Nothing was started, so the caller may try again at once. If this fails
  // too, the request stays counted.
  const giveBack = () => taken.refund().catch((e: unknown) => console.error("Failed to refund a thumbnail request:", e));

  const sourceKey = originalKey(row);
  try {
    const refusal = await checkSource(storage, sourceKey, row, generators);
    if (refusal) {
      await giveBack();
      return refusal;
    }
  } catch (e) {
    await giveBack();
    throw e;
  }

  try {
    await queue.send({ ...target, sourceKey, contentType: row.contentType, size: row.size });
  } catch (e) {
    console.error(`Failed to enqueue thumbnail regeneration for ${row.id}:`, e);
    await giveBack();
    return { ok: false, code: "thumbnail_queue_unavailable", detail: "The thumbnail queue did not accept the request; try again" };
  }
  return { ok: true, target, requestedAt: now };
}

/** Why the stored source cannot get thumbnails, or null when it may. */
async function checkSource(
  storage: RegenerateDeps["storage"], key: string, row: AssetMetadata | AssetVersion, generators: ThumbnailGenerators,
): Promise<RegenerateResult | null> {
  const head = await storage.get(key, { offset: 0, length: HEADER_BYTES });
  if (!head) return { ok: false, code: "source_missing", detail: "The source file is missing from storage" };
  const plan = planByBytes({ ...row, size: head.size }, generators, await new Response(head.body).arrayBuffer());
  return plan.engine === null ? refused(plan) : null;
}

function refused(plan: PlanRefusal): RegenerateResult {
  return { ok: false, code: plan.refusal === "unsupported" ? "thumbnail_unsupported" : "thumbnails_unavailable", detail: plan.message };
}

function limitRules(asset: AssetMetadata, { assetId, versionId }: ThumbnailTarget): LimitRule[] {
  const owner = asset.projectId ? `project:${asset.projectId}` : `session:${asset.sessionId}`;
  return [
    { key: `thumbnails:${versionId ? `version:${versionId}` : `asset:${assetId}`}`, limit: 1, windowMs: VERSION_COOLDOWN_MS },
    { key: `thumbnails:${owner}`, limit: OWNER_HOURLY_CAP, windowMs: HOUR_MS },
  ];
}

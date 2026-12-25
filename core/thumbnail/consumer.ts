import type { QueueMessage } from "../queue/port";
import type { Deps } from "../types";
import { legacyThumbKey, versionThumbKey } from "../asset/usecase/shared";
import type { AssetMetadata, AssetVersion } from "../asset/model";
import { originalKey } from "../blob/model";
import { retryDelaySeconds } from "../extraction/backoff";
import { planByBytes, planThumbnails, type InlineFormat, type Plan } from "./plan";
import { PermanentThumbnailFailure, ThumbnailTimeout, type ThumbnailTarget } from "./port";
import type { ThumbnailMessage } from "./queue";
import { THUMBNAIL_CONTENT_TYPE, THUMBNAIL_SIZES, thumbnailFilename, type ThumbnailSize } from "./sizes";

export interface GeneratedThumbnail {
  size: ThumbnailSize;
  data: ArrayBuffer;
}

/** Decodes and resizes in this process. Throws `PermanentThumbnailFailure` for a source it cannot decode. */
export type InlineGenerator = (source: ArrayBuffer, format: InlineFormat) => Promise<GeneratedThumbnail[]>;

export type ConsumerDeps = Pick<Deps, "metadata" | "versions" | "storage" | "containers" | "thumbnails">;

/** How often an image is started that does not end in time. */
const MAX_SLOW_ATTEMPTS = 2;

export async function consumeThumbnails(
  messages: QueueMessage<ThumbnailMessage>[],
  deps: ConsumerDeps,
  generateInline: InlineGenerator,
): Promise<void> {
  for (const message of messages) {
    const { assetId, versionId } = message.body;
    try {
      await processMessage(message.body, deps, generateInline);
      message.ack();
    } catch (e) {
      const name = versionId ? `${assetId}/${versionId}` : assetId;
      if (e instanceof PermanentThumbnailFailure || (e instanceof ThumbnailTimeout && message.attempts >= MAX_SLOW_ATTEMPTS)) {
        // The reason can repeat what an uploader or a decoder wrote.
        console.warn(`No thumbnails for ${name}: ${e.message.split(/[\r\n]/, 1)[0]}`);
        message.ack();
      } else {
        console.error(`Failed to generate thumbnails for ${name}:`, e);
        // The container may be starting or being replaced by a deploy, so an
        // immediate retry would use up the attempts within seconds.
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      }
    }
  }
}

async function processMessage(msg: ThumbnailMessage, deps: ConsumerDeps, generateInline: InlineGenerator): Promise<void> {
  const row = await findRow(msg, deps);
  if (!row) return dropThumbnails(msg, deps);

  try {
    const sizes = await generate(msg, row, deps, generateInline);
    const kept = await deps.thumbnails.rows.record(msg, { generatedAt: Date.now(), sizes });
    if (!kept) await dropThumbnails(msg, deps);
  } catch (e) {
    // Some sizes may have been written before the failure, and a permanent one
    // is not delivered again. After any other, the container may still be
    // writing: the retry finds no row and deletes once more.
    if (!(await findRow(msg, deps))) await dropThumbnails(msg, deps);
    throw e;
  }
}

/** The delete may have listed the prefix before these were written, so nothing else would remove them. */
async function dropThumbnails(target: ThumbnailTarget, deps: ConsumerDeps): Promise<void> {
  for (const size of THUMBNAIL_SIZES) await deps.storage.delete(thumbnailKey(target, size));
}

async function findRow({ assetId, versionId }: ThumbnailTarget, deps: ConsumerDeps) {
  if (!versionId) {
    const asset = await deps.metadata.find(assetId);
    return asset?.originalDeleted ? null : asset;
  }
  const version = await deps.versions.find(versionId);
  return version?.assetId === assetId ? version : null;
}

async function generate(
  msg: ThumbnailMessage,
  row: AssetMetadata | AssetVersion,
  deps: ConsumerDeps,
  generateInline: InlineGenerator,
): Promise<ThumbnailSize[]> {
  const { plan, source } = await decide(row, deps);
  if (plan.engine === null) throw new PermanentThumbnailFailure(plan.message);

  if (!source) {
    const { sizes } = await deps.containers.generateThumbnails({
      assetId: msg.assetId,
      versionId: msg.versionId,
      sourceKey: originalKey(row),
      contentType: msg.contentType,
    });
    return sizes;
  }

  const thumbs = await generateInline(source.bytes, source.format);
  await Promise.all(thumbs.map(({ size, data }) => deps.storage.put(
    thumbnailKey(msg, size),
    new Response(data).body as ReadableStream<Uint8Array>,
    THUMBNAIL_CONTENT_TYPE,
    data.byteLength,
  )));
  return thumbs.map(({ size }) => size);
}

/** Reads the source into memory only once its size is known to fit. */
async function decide(
  row: AssetMetadata | AssetVersion,
  deps: ConsumerDeps,
): Promise<{ plan: Plan; source?: { bytes: ArrayBuffer; format: InlineFormat } }> {
  const { generators } = deps.thumbnails;
  const byRow = planThumbnails(row, generators);
  if (byRow.engine !== "undecided") return { plan: byRow };

  const object = await deps.storage.get(originalKey(row));
  if (!object) throw new PermanentThumbnailFailure("the source file is gone");
  // A presigned upload URL outlives the upload, so the object can have been
  // replaced by a larger one since the row was written.
  const stored = { ...row, size: object.size };
  const bySize = planThumbnails(stored, generators);
  if (bySize.engine !== "undecided") {
    await object.body.cancel().catch(() => {});
    return { plan: bySize };
  }

  const bytes = await new Response(object.body).arrayBuffer();
  const plan = planByBytes(stored, generators, bytes);
  return plan.engine === "inline" ? { plan, source: { bytes, format: plan.format } } : { plan };
}

function thumbnailKey({ assetId, versionId }: ThumbnailTarget, size: ThumbnailSize): string {
  const filename = thumbnailFilename(size);
  return versionId ? versionThumbKey(assetId, versionId, filename) : legacyThumbKey(assetId, filename);
}

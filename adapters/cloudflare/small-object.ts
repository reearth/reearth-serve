import type { FileStorage } from "../../core/asset/repository";

/**
 * Objects up to this size are hashed in the queue consumer. Starting a
 * container takes longer than reading them, and holds one of the instances that
 * extraction needs.
 */
export const IN_WORKER_HASH_LIMIT = 32 * 1024 * 1024;

/** The SHA-256 of the object at `key` as stored, or null when it is larger than the limit or missing. */
export async function hashSmallObject(
  storage: Pick<FileStorage, "head" | "get" | "digest">,
  key: string,
  limit = IN_WORKER_HASH_LIMIT,
): Promise<string | null> {
  const head = await storage.head(key);
  if (!head || head.size > limit) return null;
  const object = await storage.get(key);
  if (!object) return null;
  // Replaced by a larger one in between.
  if (object.size > limit) {
    await object.body.cancel();
    return null;
  }
  return (await storage.digest(object.body, object.size)).sha256;
}

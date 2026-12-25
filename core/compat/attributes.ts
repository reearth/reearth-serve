import type { PutMeta } from "./model";

/** What GCS allows. S3 allows 2 KiB, which its clients keep to by themselves. */
const MAX_USER_META_BYTES = 8 * 1024;
/** What a header adds to each name and value. Without it, thousands of short names make headers that clients refuse to read. */
const BYTES_PER_NAME = 32;

/** Whether a response can carry `value` as its `Content-Encoding`. */
export const isContentEncoding = (value: string) => /^[a-z0-9, -]{1,64}$/i.test(value);

/** Why a write that sets `changed`, and leaves the object with `userMeta`, is refused. */
export function userMetaRefusal(changed: Record<string, string | null>, userMeta: Record<string, string>): string | null {
  for (const [name, value] of Object.entries(changed)) {
    if (name === "" || /\p{Cc}/u.test(name) || (value !== null && /[\0\r\n]/.test(value))) return "Metadata holds a name or a value that no header could.";
  }
  const entries = Object.entries(userMeta);
  const bytes = new TextEncoder().encode(entries.flat().join("")).length + entries.length * BYTES_PER_NAME;
  return bytes > MAX_USER_META_BYTES ? `An object's metadata is at most 8 KiB, with ${BYTES_PER_NAME} bytes added for each name.` : null;
}

/**
 * Why an object may not be stored with these attributes. Every write that
 * takes them from a client asks here, because every later read sends them on.
 */
export function attributesRefusal({ contentEncoding, userMeta }: Pick<PutMeta, "contentEncoding" | "userMeta">): string | null {
  return contentEncoding && !isContentEncoding(contentEncoding) ? "Invalid content encoding." : userMetaRefusal(userMeta, userMeta);
}

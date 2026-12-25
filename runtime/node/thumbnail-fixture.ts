// Shared by the thumbnail suites. Not a production module.
import { createHash } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import type { Deps } from "../../core/types";
import type { ThumbnailMessage } from "../../core/thumbnail/queue";
import type { QueueMessage } from "../../core/queue/port";
import { ISOLATE_INLINE_LIMITS, type ThumbnailGenerators } from "../../core/thumbnail/port";
import { buildNodeRuntime } from "./deps";

export const SESSION = "session-a";

export function chunk(type: string, data: Uint8Array): Uint8Array {
  const body = Buffer.concat([Buffer.from(type), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** A solid grey PNG. `claimed` puts another size in the header than the pixels have. */
export function png(width: number, height: number, claimed = { width, height }): Uint8Array<ArrayBuffer> {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(claimed.width, 0);
  ihdr.writeUInt32BE(claimed.height, 4);
  ihdr[8] = 8;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 0x80)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return new Uint8Array(Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ]));
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export const GIF = new Uint8Array(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));

export async function put(deps: Pick<Deps, "storage">, key: string, bytes: Uint8Array<ArrayBuffer>, contentType = "image/png"): Promise<void> {
  await deps.storage.put(key, new Blob([bytes]).stream(), contentType, bytes.length);
}

export const INLINE_ONLY: ThumbnailGenerators = { inline: ISOLATE_INLINE_LIMITS, container: false };
export const WITH_CONTAINER: ThumbnailGenerators = { inline: ISOLATE_INLINE_LIMITS, container: true };

/** The Node runtime's SQLite and memory adapters, with generators it does not have. */
export function world(generators: ThumbnailGenerators = INLINE_ONLY, env: Record<string, string> = {}) {
  const runtime = buildNodeRuntime({ BASE_URL: "https://serve.example.test", ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true", BLOB_STORAGE_ENABLED: "true", ...env });
  const deps: Deps = { ...runtime.deps, thumbnails: { ...runtime.deps.thumbnails, generators } };
  return { deps, queue: runtime.thumbnailQueue };
}

export type Settled = QueueMessage<ThumbnailMessage> & { outcome: "ack" | "retry" | null; delaySeconds?: number };

export function message(body: ThumbnailMessage): Settled {
  return {
    body, attempts: 1, outcome: null,
    ack() { this.outcome = "ack"; },
    retry(options) { this.outcome = "retry"; this.delaySeconds = options?.delaySeconds; },
  };
}

export async function keys(deps: Pick<Deps, "storage">, prefix: string): Promise<string[]> {
  return (await deps.storage.list(prefix)).keys;
}

/** A 16 x 16 progressive JPEG with empty scans; `before` goes in front of its frame. */
export function jpegWithScans(scans: number, before: number[] = []): Uint8Array<ArrayBuffer> {
  const frame = [0xff, 0xc2, 0, 11, 8, 0, 16, 0, 16, 1, 1, 0x11, 0];
  return new Uint8Array([0xff, 0xd8, ...before, ...frame, ...Array(scans).fill([0xff, 0xda, 0, 2]).flat(), 0xff, 0xd9]);
}

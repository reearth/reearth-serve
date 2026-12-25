import type { FileStorage } from "../asset/repository";
import { chunksOf, type Chunks } from "./chunks";

/** Read past rather than asked for again, which is a storage request of its own. */
const MAX_SKIP = 1024 * 1024;
const NO_BYTES = new Uint8Array(0);

/** One version of a stored object. */
export interface StoredObject {
  storage: FileStorage;
  key: string;
  size: number;
  etag: string | undefined;
}

export type ObjectBytesOpen = { ok: true; bytes: ObjectBytes } | { ok: false; reason: "missing" | "changed" };

/** Reads the part of an object from an offset to `end`, forwards, and never more than its caller asks for. */
export class ObjectBytes {
  private chunk: Uint8Array = NO_BYTES;
  private last = 0;
  private again = false;
  private canceled = false;

  private constructor(
    private readonly object: StoredObject,
    private body: Chunks,
    private at: number,
    private readonly end: number,
  ) {}

  static async open(object: StoredObject, start: number, end: number): Promise<ObjectBytesOpen> {
    const body = await openBody(object, start, end);
    return typeof body === "string" ? { ok: false, reason: body } : { ok: true, bytes: new ObjectBytes(object, body, start, end) };
  }

  /** At least one byte and at most `max`, or null at the end. */
  async next(max: number): Promise<Uint8Array | null> {
    if (this.at === this.end) return null;
    if (this.again) {
      this.again = false;
      this.at++;
      return Uint8Array.of(this.last);
    }
    while (this.chunk.byteLength === 0) {
      const value = await this.body.next();
      if (this.canceled) throw new Error(`the read of ${this.object.key} was canceled`);
      if (!value) throw new Error(`${this.object.key} ended ${this.end - this.at} bytes short`);
      this.chunk = value;
    }
    const part = this.chunk.subarray(0, Math.min(max, this.end - this.at));
    this.chunk = this.chunk.subarray(part.byteLength);
    this.at += part.byteLength;
    this.last = part[part.byteLength - 1];
    return part;
  }

  /** Moves on to `offset`, or back by the one byte that two deflate segments may share. */
  async seek(offset: number): Promise<void> {
    if (offset === this.at - 1) {
      this.at = offset;
      this.again = true;
      return;
    }
    if (offset < this.at || offset > this.end) throw new Error(`no way from byte ${this.at} to ${offset} of ${this.object.key}`);
    if (offset - this.at > MAX_SKIP) {
      await this.body.cancel().catch(() => {});
      const body = await openBody(this.object, offset, this.end);
      if (typeof body === "string") throw new Error(`${this.object.key} is ${body}`);
      this.body = body;
      this.chunk = NO_BYTES;
      this.at = offset;
      if (this.canceled) this.cancel();
      return;
    }
    while (this.at < offset) await this.next(offset - this.at);
  }

  /** Stops the storage read, a pending one included. */
  cancel(): void {
    this.canceled = true;
    this.chunk = NO_BYTES;
    this.body.cancel().catch(() => {});
  }
}

async function openBody(object: StoredObject, start: number, end: number): Promise<Chunks | "missing" | "changed"> {
  const file = await object.storage.get(object.key, { offset: start, length: end - start });
  if (!file) return "missing";
  const size = file.range?.totalSize ?? file.size;
  if (size !== object.size || (object.etag && file.etag && file.etag !== object.etag)) {
    await file.body.cancel().catch(() => {});
    return "changed";
  }
  return chunksOf(file.body);
}

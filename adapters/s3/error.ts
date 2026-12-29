export function invalidParts(status: number | null, code: string | undefined): boolean {
  return (status === 400 || status === 200) &&
    (code === "InvalidPart" || code === "InvalidPartOrder" || code === "EntityTooSmall");
}

export const MISSING_BUCKET = "NoSuchBucket";

/**
 * A failed call to the object store.
 *
 * It holds only an operation name, a status and a code. A store's error body
 * repeats the access key ID and the string to sign, a presigned URL grants
 * access by itself, and object keys contain file names, so none of them may
 * reach a message, a property or a `cause`.
 */
export class S3Error extends Error {
  readonly operation: string;
  /** Null when no usable response arrived. */
  readonly status: number | null;
  readonly code: string | undefined;

  constructor(failure: { operation: string; status: number | null; code?: string }) {
    const { operation, status, code } = failure;
    super(`object store ${operation} failed (${[status ?? "no response", code].filter(Boolean).join(" ")})`);
    this.name = "S3Error";
    this.operation = operation;
    this.status = status;
    this.code = code;
  }

  /**
   * The store says the object or upload is not there. A missing bucket is a
   * misconfiguration, and a 404 without a code came from something else.
   */
  get isMissing(): boolean {
    // A store that keeps objects as files refuses names S3 would accept, so no
    // object can exist under such a key.
    return this.code === "KeyTooLongError" || (this.status === 404 && this.code !== undefined && this.code !== MISSING_BUCKET);
  }

  get isTransient(): boolean {
    if (this.status === null) return this.code === "ECONNRESET" || this.code === "EPIPE";
    return [500, 502, 503, 504].includes(this.status);
  }
}

import type { UploadPart } from "../../core/asset/model";
import { sha256HexToBase64 } from "../../core/asset/integrity";
import type { PresignedPut, PresignedPutOptions, PresignedUrlGenerator } from "../../core/asset/repository";
import { InvalidPartsError } from "../../core/asset/repository";
import { invalidParts, S3Error } from "./error";
import { requireObjectPath, type S3Client } from "./client";
import { abortUpload, completeUpload, createUpload } from "./multipart";

export class S3PresignedUrlGenerator implements PresignedUrlGenerator {
  readonly #client: S3Client;
  /** The part URL asked for last, for each upload that still waits for one. */
  readonly #lastPart = new Map<string, Promise<string>>();

  constructor(client: S3Client) {
    this.#client = client;
  }

  async generatePutUrl(
    key: string,
    contentType: string,
    expiresInSeconds: number,
    options?: PresignedPutOptions,
  ): Promise<PresignedPut> {
    const extra = { ...checksumHeaders(options?.sha256), ...(options?.createOnly && { "If-None-Match": "*" }) };
    const url = await this.#client.presign({
      method: "PUT",
      path: requireObjectPath(key),
      headers: { ...contentHeaders(contentType, options?.contentEncoding), ...extra },
      expiresInSeconds,
    });
    return { url, headers: extra };
  }

  async createMultipartUpload(key: string, contentType: string, options?: { contentEncoding?: string }): Promise<string> {
    return createUpload(this.#client, requireObjectPath(key), contentHeaders(contentType, options?.contentEncoding));
  }

  /**
   * An upload can ask for 10,000 of these at once, so each upload has them signed
   * one after another. A signature is computed off the main thread, so other
   * requests, and other uploads, run between them.
   */
  async generateUploadPartUrl(key: string, uploadId: string, partNumber: number, expiresInSeconds: number): Promise<string> {
    const previous = this.#lastPart.get(uploadId);
    const url = (async () => {
      await previous?.catch(() => {});
      return this.#client.presign({
        method: "PUT",
        path: requireObjectPath(key),
        query: { partNumber: String(partNumber), uploadId },
        expiresInSeconds,
      });
    })();
    this.#lastPart.set(uploadId, url);
    try {
      return await url;
    } finally {
      if (this.#lastPart.get(uploadId) === url) this.#lastPart.delete(uploadId);
    }
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: UploadPart[]): Promise<void> {
    try {
      await completeUpload(this.#client, requireObjectPath(key), uploadId, parts);
    } catch (e) {
      if (e instanceof S3Error && invalidParts(e.status, e.code)) throw new InvalidPartsError();
      throw e;
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await abortUpload(this.#client, requireObjectPath(key), uploadId);
  }
}

/** Has the store check the body against a declared SHA-256 and keep it as the object's checksum. */
export function checksumHeaders(sha256: string | undefined): Record<string, string> {
  return sha256 ? { "x-amz-checksum-sha256": sha256HexToBase64(sha256) } : {};
}

export function contentHeaders(contentType: string, contentEncoding: string | undefined): Record<string, string> {
  return { "Content-Type": contentType, ...(contentEncoding && { "Content-Encoding": contentEncoding }) };
}

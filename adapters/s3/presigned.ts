import type { UploadPart } from "../../core/asset/model";
import { sha256HexToBase64 } from "../../core/asset/integrity";
import type { PresignedPut, PresignedUrlGenerator } from "../../core/asset/repository";
import { requireObjectPath, type S3Client } from "./client";
import { abortUpload, completeUpload, createUpload } from "./multipart";

export class S3PresignedUrlGenerator implements PresignedUrlGenerator {
  readonly #client: S3Client;

  constructor(client: S3Client) {
    this.#client = client;
  }

  async generatePutUrl(
    key: string,
    contentType: string,
    expiresInSeconds: number,
    options?: { contentEncoding?: string; sha256?: string },
  ): Promise<PresignedPut> {
    // Signed, so a client cannot leave it out, and returned, so the client can send it.
    const checksum = checksumHeaders(options?.sha256);
    const url = await this.#client.presign({
      method: "PUT",
      path: requireObjectPath(key),
      headers: { ...contentHeaders(contentType, options?.contentEncoding), ...checksum },
      expiresInSeconds,
    });
    return { url, headers: checksum };
  }

  async createMultipartUpload(key: string, contentType: string, options?: { contentEncoding?: string }): Promise<string> {
    return createUpload(this.#client, requireObjectPath(key), contentHeaders(contentType, options?.contentEncoding));
  }

  async generateUploadPartUrl(key: string, uploadId: string, partNumber: number, expiresInSeconds: number): Promise<string> {
    return this.#client.presign({
      method: "PUT",
      path: requireObjectPath(key),
      query: { partNumber: String(partNumber), uploadId },
      expiresInSeconds,
    });
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: UploadPart[]): Promise<void> {
    await completeUpload(this.#client, requireObjectPath(key), uploadId, parts);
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

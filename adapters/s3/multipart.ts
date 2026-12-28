import type { UploadPart } from "../../core/asset/model";
import type { ObjectPath, S3Client } from "./client";
import { S3Error } from "./error";
import { completeUploadBody, completionErrorCode, elementText, errorCode, completedUploadResult } from "./xml";

const MAX_RESULT_BYTES = 1024 * 1024;

export async function createUpload(client: S3Client, path: ObjectPath, headers: Record<string, string>): Promise<string> {
  const operation = "CreateMultipartUpload";
  const xml = await client.sendForText({ operation, method: "POST", path, query: { uploads: "" }, headers }, MAX_RESULT_BYTES);
  const uploadId = elementText(xml, "UploadId");
  if (!uploadId) throw new S3Error({ operation, status: 200, code: errorCode(xml) });
  return uploadId;
}

export async function completeUpload(
  client: S3Client,
  path: ObjectPath,
  uploadId: string,
  parts: readonly UploadPart[],
): Promise<void> {
  const operation = "CompleteMultipartUpload";
  const body = Buffer.from(completeUploadBody(parts));
  const xml = await client.sendForText(
    {
      operation,
      method: "POST",
      path,
      query: { uploadId },
      headers: { "Content-Type": "application/xml", "Content-Length": String(body.byteLength) },
      body: [body],
    },
    MAX_RESULT_BYTES,
  );
  // S3 sends the 200 before it assembles the object, and reports a failure in
  // the body.
  if (!completedUploadResult(xml)) {
    throw new S3Error({ operation, status: 200, code: completionErrorCode(xml) });
  }
}

export async function abortUpload(client: S3Client, path: ObjectPath, uploadId: string): Promise<void> {
  try {
    await client.sendForHeaders({ operation: "AbortMultipartUpload", method: "DELETE", path, query: { uploadId } });
  } catch (e) {
    if (!(e instanceof S3Error && e.isMissing)) throw e;
  }
}

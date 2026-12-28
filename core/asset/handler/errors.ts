import type { Refusal } from "../../errors";
import { InvalidPartsError } from "../repository";
import { NotGzipError } from "../compression";
import { ChecksumMismatchError, DeclaredSizeExceededError, UPLOAD_UNDER_VERIFICATION_MESSAGE, UploadUnderVerificationError, VerificationStoppedError } from "../integrity";
import { BLOB_UNAVAILABLE_MESSAGE, BlobUnavailableError } from "../../blob/usecase";

export const CHECKSUM_MISMATCH_MESSAGE = "Declared SHA-256 does not match the uploaded bytes; nothing was stored";

/** Upload errors a client can act on. The route handles or rethrows everything else. */
export function uploadErrorResponse(e: unknown): Refusal | undefined {
  if (e instanceof InvalidPartsError) return { ok: false, code: "invalid_parts", detail: e.message };
  if (e instanceof NotGzipError) return { ok: false, code: "not_gzip", detail: e.message };
  if (e instanceof ChecksumMismatchError) return { ok: false, code: "checksum_mismatch", detail: CHECKSUM_MISMATCH_MESSAGE };
  if (e instanceof DeclaredSizeExceededError) return { ok: false, code: "declared_size_exceeded", detail: e.message };
  if (e instanceof UploadUnderVerificationError) {
    return { ok: false, code: "upload_under_verification", detail: UPLOAD_UNDER_VERIFICATION_MESSAGE };
  }
  if (e instanceof VerificationStoppedError) return { ok: false, code: "verification_stopped", detail: e.message };
  if (e instanceof BlobUnavailableError) return { ok: false, code: "blob_unavailable", detail: BLOB_UNAVAILABLE_MESSAGE };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("each upload error has its own status and code", async () => {
    const { ERROR_CODES } = await import("../../../shared/api");
    for (const [error, code, status] of [
      [new InvalidPartsError(), "invalid_parts", 400],
      [new NotGzipError(), "not_gzip", 400],
      [new ChecksumMismatchError("a".repeat(64)), "checksum_mismatch", 422],
      [new DeclaredSizeExceededError(), "declared_size_exceeded", 422],
      [new UploadUnderVerificationError("a1"), "upload_under_verification", 409],
      [new VerificationStoppedError("j1"), "verification_stopped", 409],
      [new BlobUnavailableError("blobs/ws/x"), "blob_unavailable", 409],
    ] as const) {
      expect(uploadErrorResponse(error)?.code).toBe(code);
      expect(ERROR_CODES[code]).toBe(status);
    }
  });

  test("other errors are left to the route", () => {
    expect(uploadErrorResponse(new Error("exceeds storage capacity"))).toBeUndefined();
    expect(uploadErrorResponse("boom")).toBeUndefined();
  });
}

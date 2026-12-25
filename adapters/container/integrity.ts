import { createHash } from "node:crypto";
import type { FileStorage } from "../../core/asset/repository";
import type { IntegrityVerifierParams } from "../../core/container/port";

/**
 * Hash verification (ADR-017 §2) for launchers that need no container for it:
 * it is one sequential read, and it parses nothing. Throws when the object is
 * missing or the read breaks; the consumer retries.
 */
export async function hashInProcess(storage: FileStorage, params: IntegrityVerifierParams): Promise<{ sha256: string }> {
  const object = await storage.get(params.objectKey);
  if (!object) throw new Error(`object ${params.objectKey} not found`);
  const hash = createHash("sha256");
  const reader = (object.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  return { sha256: hash.digest("hex") };
}

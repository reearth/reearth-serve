import type { BucketName, CredentialId } from "../../core/compat/model";
import type { CompatStore } from "../../core/compat/repository";
import type { ServiceRole } from "../../core/auth/types";

/** Stores the credentials that services made up by a test act with, since a write reads its credential again before it ends. */
export async function storeCredentials(
  compat: Pick<CompatStore, "insertCredential">, ids: string[],
  { role = "editor", bucket = "media", projectId = "p1" }: { role?: ServiceRole; bucket?: string; projectId?: string } = {},
): Promise<void> {
  for (const id of ids) {
    await compat.insertCredential({
      id: id as CredentialId, projectId, bucket: bucket as BucketName, role, clientEmail: `${id}@example.test`, publicJwk: {},
      label: null, createdBy: "u1", createdAt: 0, revokedAt: null,
    });
  }
}

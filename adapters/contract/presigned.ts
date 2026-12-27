import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import type { FileStorage, PresignedUrlGenerator } from "../../core/asset/repository";
import { bytes, readText } from "./bytes";

export type PresignedFixture = {
  generator: PresignedUrlGenerator;
  /** Reads what was uploaded. */
  storage: FileStorage;
  /** Size of every part but the last. Stores refuse smaller ones. */
  partBytes: number;
};

/** What every `PresignedUrlGenerator` adapter promises to a client that only has the URL. */
export function presignedUrlContract(create: () => PresignedFixture | Promise<PresignedFixture>): void {
  describe("PresignedUrlGenerator contract", () => {
    let fixture: PresignedFixture;
    beforeAll(async () => {
      fixture = await create();
    });
    const unique = () => `${crypto.randomUUID()}/my file+1.txt`;

    async function putPart(key: string, uploadId: string, partNumber: number, body: Uint8Array<ArrayBuffer>) {
      const url = await fixture.generator.generateUploadPartUrl(key, uploadId, partNumber, 60);
      const response = await fetch(url, { method: "PUT", body });
      expect(response.status).toBe(200);
      return { partNumber, etag: response.headers.get("etag") ?? "" };
    }

    test("a PUT URL stores the object with the headers it was made for", async () => {
      const key = unique();
      const { url, headers: extra } = await fixture.generator.generatePutUrl(key, "application/json", 60, { contentEncoding: "gzip" });
      expect(extra).toEqual({});
      const headers = { "Content-Type": "application/json", "Content-Encoding": "gzip" };
      expect((await fetch(url, { method: "PUT", headers, body: bytes("{}") })).status).toBe(200);
      const file = await fixture.storage.get(key);
      expect(file).toMatchObject({ size: 2, contentType: "application/json", contentEncoding: "gzip" });
      expect(await readText(file!.body)).toBe("{}");
    });

    test("a PUT URL made for a SHA-256 takes only the bytes that hash to it", async () => {
      const key = unique();
      const right = bytes("right");
      const sha256 = createHash("sha256").update(right).digest("hex");
      const { url, headers: extra } = await fixture.generator.generatePutUrl(key, "text/plain", 60, { sha256 });
      const headers = { "Content-Type": "text/plain", ...extra };
      const wrong = await fetch(url, { method: "PUT", headers, body: bytes("wrong") });
      expect(wrong.ok).toBe(false);
      const undeclared = await fetch(url, { method: "PUT", headers: { "Content-Type": "text/plain" }, body: right });
      expect(undeclared.ok).toBe(false);
      expect(await fixture.storage.head(key)).toBeNull();
      expect((await fetch(url, { method: "PUT", headers, body: right })).status).toBe(200);
      expect(await fixture.storage.head(key)).toMatchObject({ size: 5, sha256 });
    });

    test("a PUT URL made to create only takes one write", async () => {
      const key = unique();
      const { url, headers: extra } = await fixture.generator.generatePutUrl(key, "text/plain", 60, { createOnly: true });
      const put = (body: string, headers: Record<string, string> = extra) =>
        fetch(url, { method: "PUT", headers: { "Content-Type": "text/plain", ...headers }, body: bytes(body) });
      expect((await put("first")).status).toBe(200);
      expect((await put("other")).status).toBe(412);
      expect((await put("other", {})).status).toBe(403);
      expect(await readText((await fixture.storage.get(key))!.body)).toBe("first");
    });

    test("parts reported out of order become one object in part order", async () => {
      const key = unique();
      const uploadId = await fixture.generator.createMultipartUpload(key, "text/csv", { contentEncoding: "identity" });
      const first = new Uint8Array(fixture.partBytes).fill(0x61);
      const second = await putPart(key, uploadId, 2, bytes("end"));
      const parts = [second, await putPart(key, uploadId, 1, first)];
      expect(await fixture.storage.head(key)).toBeNull();
      await fixture.generator.completeMultipartUpload(key, uploadId, parts);
      const file = await fixture.storage.get(key, { offset: first.byteLength - 1, length: 10 });
      expect(file).toMatchObject({ size: first.byteLength + 3, contentType: "text/csv", contentEncoding: "identity" });
      expect(await readText(file!.body)).toBe("aend");
    });

    test("an aborted upload stores nothing, cannot be completed, and can be aborted again", async () => {
      const key = unique();
      const uploadId = await fixture.generator.createMultipartUpload(key, "text/plain");
      const part = await putPart(key, uploadId, 1, bytes("part"));
      await fixture.generator.abortMultipartUpload(key, uploadId);
      await expect(fixture.generator.completeMultipartUpload(key, uploadId, [part])).rejects.toThrow();
      expect(await fixture.storage.head(key)).toBeNull();
      await fixture.generator.abortMultipartUpload(key, uploadId);
    });
  });
}

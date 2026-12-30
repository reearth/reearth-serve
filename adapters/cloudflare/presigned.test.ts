import { afterEach, describe, expect, test, vi } from "vitest";
import { InvalidPartsError } from "../../core/asset/repository";
import { S3Error } from "../s3/error";
import { errorXml, fakeStore } from "../s3/fake-store";
import { R2PresignedUrlGenerator } from "./presigned";

const generator = new R2PresignedUrlGenerator({
  endpoint: "https://acct.r2.cloudflarestorage.com",
  accessKeyId: "AKID",
  secretAccessKey: "secret",
  bucket: "bkt",
});

async function putPath(key: string): Promise<URL> {
  return new URL((await generator.generatePutUrl(key, "text/plain", 60)).url);
}

describe("R2PresignedUrlGenerator object URLs", () => {
  test("a dot-segment filename stays inside the asset prefix", async () => {
    const url = await putPath("assets/abc/%2e%2e");
    expect(url.pathname).toBe("/bkt/assets/abc/%252e%252e");
  });

  test("query and fragment characters stay part of the key", async () => {
    const url = await putPath("assets/abc/a?x=1#b");
    expect(url.pathname).toBe("/bkt/assets/abc/a%3Fx%3D1%23b");
    expect(url.searchParams.has("x")).toBe(false);
  });

  test("ordinary filenames keep their usual encoding", async () => {
    const url = await putPath("assets/abc/my file.json");
    expect(url.pathname).toBe("/bkt/assets/abc/my%20file.json");
  });
});

describe("R2PresignedUrlGenerator checksum (ADR-017 §2)", () => {
  // sha256("hello")
  const HELLO = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  test("a declared sha256 is signed in as x-amz-checksum-sha256 and returned for the client", async () => {
    const put = await generator.generatePutUrl("assets/abc/a.txt", "text/plain", 60, { sha256: HELLO });
    const url = new URL(put.url);
    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toContain("x-amz-checksum-sha256");
    expect(put.headers).toEqual({ "x-amz-checksum-sha256": "LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=" });
  });

  test("the condition of a URL that may only create is signed and returned for the client", async () => {
    const put = await generator.generatePutUrl("assets/abc/a.txt", "text/plain", 60, { createOnly: true });
    expect(new URL(put.url).searchParams.get("X-Amz-SignedHeaders")).toBe("host;if-none-match");
    expect(put.headers).toEqual({ "If-None-Match": "*" });
  });

  test("without a declared sha256 no checksum header is signed or returned", async () => {
    const put = await generator.generatePutUrl("assets/abc/a.txt", "text/plain", 60);
    expect(new URL(put.url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(put.headers).toEqual({});
  });
});

describe("R2PresignedUrlGenerator.completeMultipartUpload", () => {
  afterEach(() => void vi.unstubAllGlobals());

  test.each([
    [400, "InvalidPart"], [400, "InvalidPartOrder"], [400, "EntityTooSmall"], [200, "InvalidPart"],
  ] as const)("recognizes rejected parts in a %i %s response", async (status, code) => {
    const store = await fakeStore((_, res) => void res.writeHead(status).end(errorXml(code)));
    const urls = new R2PresignedUrlGenerator({ endpoint: store.config.endpoint, accessKeyId: "test", secretAccessKey: "test", bucket: "bkt" });
    await expect(urls.completeMultipartUpload("a", "id", [])).rejects.toBeInstanceOf(InvalidPartsError);
  });

  test.each([
    [404, errorXml("NoSuchUpload"), "NoSuchUpload"], [403, errorXml("AccessDenied"), "AccessDenied"],
    [200, errorXml("InternalError"), "InternalError"], [503, errorXml("InvalidPart"), "InvalidPart"],
    [400, errorXml("InvalidPartNumber"), "InvalidPartNumber"], [400, errorXml("bad code"), undefined],
    [200, "unreadable", undefined], [400, "<CompleteMultipartUploadResult/>", undefined],
  ] as const)("retains only a plain store code on failure (%i %s)", async (status, body, code) => {
    // Make the signed client's retry delays deterministic.
    using random = vi.spyOn(Math, "random").mockReturnValue(0);
    const store = await fakeStore((_, res) => void res.writeHead(status).end(body));
    const urls = new R2PresignedUrlGenerator({ endpoint: store.config.endpoint, accessKeyId: "test", secretAccessKey: "test", bucket: "bkt" });
    const error = await urls.completeMultipartUpload("a", "id", []).catch((e) => e);
    expect(error).toBeInstanceOf(S3Error);
    expect(error).toMatchObject({ operation: "CompleteMultipartUpload", status, code });
    expect(error.message).not.toContain("it broke");
  });

  async function sentFor(etag: string): Promise<string> {
    const fetch = vi.fn(async (_: Request) => new Response("<CompleteMultipartUploadResult/>"));
    vi.stubGlobal("fetch", fetch);
    await generator.completeMultipartUpload("assets/abc/a.bin", "u1", [{ partNumber: 1, etag }]);
    return fetch.mock.calls[0][0].text();
  }

  test("sends an ETag as the store gave it", async () => {
    expect(await sentFor('"9b2cf535f27731c974343645a3985328"')).toBe(
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"9b2cf535f27731c974343645a3985328"</ETag></Part></CompleteMultipartUpload>',
    );
  });

  test("sends markup in an ETag as text", async () => {
    expect(await sentFor("a</ETag></Part><Part>&")).toBe(
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>a&#60;/ETag&#62;&#60;/Part&#62;&#60;Part&#62;&#38;</ETag></Part></CompleteMultipartUpload>",
    );
  });
});

describe("R2PresignedUrlGenerator.abortMultipartUpload", () => {
  afterEach(() => void vi.unstubAllGlobals());

  const abortAnswered = (status: number, code: string) => {
    const fetch = vi.fn(async () => new Response(`<Error><Code>${code}</Code></Error>`, { status }));
    vi.stubGlobal("fetch", fetch);
    return { fetch, aborted: generator.abortMultipartUpload("assets/abc/a.bin", "u1") };
  };

  test("an upload that the store does not know any more counts as aborted", async () => {
    await expect(abortAnswered(404, "NoSuchUpload").aborted).resolves.toBeUndefined();
  });

  test.each([
    [404, "NoSuchBucket"], [403, "AccessDenied"], [400, "NoSuchUpload"], [503, "SlowDown"],
  ])("%i %s is a failure, after one request", async (status, code) => {
    const { fetch, aborted } = abortAnswered(status, code);
    await expect(aborted).rejects.toThrow(String(status));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

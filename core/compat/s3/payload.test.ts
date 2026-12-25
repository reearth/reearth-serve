import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { ServicePrincipal } from "../../auth/types";
import { checksumOf } from "../checksum";
import type { AuthenticatedRequest } from "./auth";
import { BLOCK_BYTES, bodyless, MAX_OBJECT_BYTES, openBody, readBody } from "./payload";
import { signerOf } from "./sigv4";

/** The chunked and trailer examples of the Amazon S3 API reference, with the example key it publishes. */
const SEED = "4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9";
const TRAILER_SEED = "106e2a8a18243abcf37539882f36619c00e2dfc72633413f02d3b74544bfeb8e";
const FIRST = "a".repeat(65536);
const SECOND = "a".repeat(1024);
const DATA = FIRST + SECOND;
const SIGNED = "STREAMING-AWS4-HMAC-SHA256-PAYLOAD";
const SIGNED_BODY = [
  `10000;chunk-signature=ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648\r\n${FIRST}\r\n`,
  `400;chunk-signature=0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497\r\n${SECOND}\r\n`,
  "0;chunk-signature=b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9\r\n\r\n",
].join("");
const TRAILER_BODY = [
  `10000;chunk-signature=b474d8862b1487a5145d686f57f013e54db672cee1c953b3010fb58501ef5aa2\r\n${FIRST}\r\n`,
  `400;chunk-signature=1c1344b170168f8e65b41376b44b20fe354e373826ccbbe2c1d40a8cae51e5c7\r\n${SECOND}\r\n`,
  "0;chunk-signature=2ca2aba2005185cf7159c6277faf83795951dd77a3a99e6e65d5c9f85863f992\r\n",
  "x-amz-checksum-crc32c:sOO8/Q==\r\n",
  "x-amz-trailer-signature:d81f82fc3505edab99d459891051a732e8730629a2e4a59689829ca17fe2e435\r\n\r\n",
].join("");
const trailerHeaders = { "x-amz-trailer": "x-amz-checksum-crc32c", "x-amz-decoded-content-length": String(DATA.length) };

async function open(text: string, payload: string, headers: Record<string, string> = {}, over: Partial<AuthenticatedRequest> = {}, piece = 7000) {
  const all: Record<string, string> = { "content-length": String(text.length), ...headers };
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, at += piece));
    },
  });
  const auth: AuthenticatedRequest = {
    service: {} as ServicePrincipal, query: [], amzHeaders: [], payload, presigned: false, header: (name) => all[name] ?? null,
    chunks: { seed: SEED, signer: await signerOf("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "20130524T000000Z", { date: "20130524", region: "us-east-1" }) },
    ...over,
  };
  return { request: new Request("https://s3.example.test/b/k", { method: "PUT", body, duplex: "half" } as RequestInit), auth };
}

/** The bytes a reader got, and the code the body was refused with. */
async function outcome(...args: Parameters<typeof open>): Promise<{ text: string; code: string | null; checksum: unknown }> {
  const { request, auth } = await open(...args);
  const body = await openBody(request, auth);
  if (!body.ok) return { text: "", code: body.error.code, checksum: null };
  let text = "";
  try {
    for await (const piece of body.value.stream as unknown as AsyncIterable<Uint8Array>) text += new TextDecoder().decode(piece);
  } catch (e) {
    const refused = body.value.refusal();
    if (!refused) throw e;
    return { text, code: refused.code, checksum: body.value.checksum() };
  }
  return { text, code: null, checksum: body.value.checksum() };
}

describe("small chunks", () => {
  const TYPE = "STREAMING-UNSIGNED-PAYLOAD-TRAILER";
  const inChunks = (text: string, sizes: (i: number) => number) => {
    let body = "";
    for (let at = 0, i = 0; at < text.length; i++) {
      const data = text.slice(at, at += sizes(i));
      body += `${data.length.toString(16)}\r\n${data}\r\n`;
    }
    return `${body}0\r\nx-amz-checksum-crc32c:${checksumOf("crc32c", new TextEncoder().encode(text)).value}\r\n\r\n`;
  };
  const headers = (size: number) => ({ "x-amz-trailer": "x-amz-checksum-crc32c", "x-amz-decoded-content-length": String(size) });

  test.each([1, 63, BLOCK_BYTES - 1, BLOCK_BYTES, BLOCK_BYTES + 1, 2 * BLOCK_BYTES, 2 * BLOCK_BYTES + 7])("%i bytes are handed on in blocks, however they were cut", async (size) => {
    const text = Array.from({ length: size }, (_, i) => String.fromCharCode(33 + (i * 7) % 90)).join("");
    for (const sizes of [() => 1, () => 1000, (i: number) => 1 + (i * 7919) % 90_000, () => size]) {
      for (const read of [size < 1000 ? 1 : 997, 65_536]) {
        const { request, auth } = await open(inChunks(text, sizes), TYPE, headers(size), {}, read);
        const body = await openBody(request, auth);
        if (!body.ok) throw new Error(body.error.code);
        const pieces: Uint8Array[] = [];
        for await (const piece of body.value.stream as unknown as AsyncIterable<Uint8Array>) pieces.push(piece);
        expect(Buffer.concat(pieces).toString("latin1")).toBe(text);
        expect(pieces.length).toBe(Math.ceil(size / BLOCK_BYTES));
      }
    }
  });

  test("a refused trailer still leaves the last block out", async () => {
    const text = "a".repeat(BLOCK_BYTES + 10);
    const refused = await outcome(inChunks(text, () => 5).replace(/crc32c:.{8}/, "crc32c:AAAAAA=="), TYPE, headers(text.length));
    expect([refused.code, refused.text.length]).toEqual(["BadDigest", BLOCK_BYTES]);
  });
});

describe("signed chunks", () => {
  const size = { "x-amz-decoded-content-length": String(DATA.length) };
  const trailerSeed = async () => ({ chunks: { ...(await open("", "")).auth.chunks, seed: TRAILER_SEED } });

  test.each([13, 100, 7000, 1_000_000])("the published example decodes, split every %i bytes", async (piece) => {
    expect(await outcome(SIGNED_BODY, SIGNED, size, {}, piece)).toEqual({ text: DATA, code: null, checksum: null });
  });

  test("the published trailer example decodes and gives its checksum", async () => {
    expect(await outcome(TRAILER_BODY, `${SIGNED}-TRAILER`, trailerHeaders, await trailerSeed()))
      .toEqual({ text: DATA, code: null, checksum: { algorithm: "crc32c", value: "sOO8/Q==" } });
  });

  test.each<[string, (body: string) => string, string]>([
    ["a changed byte in the first chunk", (b) => b.replace("\r\naaaa", "\r\nabaa"), "SignatureDoesNotMatch"],
    ["a changed chunk signature", (b) => b.replace("0055627c", "0055627d"), "SignatureDoesNotMatch"],
    ["a changed final signature", (b) => b.replace("b6c6ea8a", "b6c6ea8b"), "SignatureDoesNotMatch"],
    ["a dropped chunk", (b) => b.slice(0, b.indexOf("400;")) + b.slice(b.indexOf("0;chunk-signature=b6c6")), "SignatureDoesNotMatch"],
    ["no final chunk", (b) => b.slice(0, b.indexOf("0;chunk-signature=b6c6")), "IncompleteBody"],
    ["a cut chunk", (b) => b.slice(0, 40_000), "IncompleteBody"],
    ["bytes after the end", (b) => `${b}x`, "InvalidRequest"],
    ["a trailer nobody announced", (b) => `${b.slice(0, -2)}x-amz-checksum-crc32c:sOO8/Q==\r\n\r\n`, "MalformedTrailerError"],
    ["no chunk signature", (b) => b.replace(/;chunk-signature=[0-9a-f]+/, ""), "InvalidRequest"],
    ["a chunk larger than the declared length", (b) => b.replace("10000;", "fffff;"), "IncompleteBody"],
    ["an endless chunk header", () => "0".repeat(100_000), "InvalidRequest"],
  ])("%s is refused before the last bytes are given", async (_, change, code) => {
    const got = await outcome(change(SIGNED_BODY), SIGNED, size);
    expect(got.code).toBe(code);
    expect(got.text.length).toBeLessThan(DATA.length);
  });

  test("a small chunk before the last is refused", async () => {
    expect((await outcome(SIGNED_BODY.replace("10000;", "400;"), SIGNED, size)).code).not.toBeNull();
  });

  test.each<[string, (body: string) => string, string]>([
    ["a changed checksum", (b) => b.replace("sOO8/Q==", "sOO8/A=="), "SignatureDoesNotMatch"],
    ["a changed trailer signature", (b) => b.replace("d81f82fc", "d81f82fd"), "SignatureDoesNotMatch"],
    ["another trailer", (b) => b.replace("checksum-crc32c", "checksum-crc32"), "MalformedTrailerError"],
    ["no trailer signature", (b) => b.replace(/x-amz-trailer-signature.*\r\n\r\n/, "\r\n"), "MalformedTrailerError"],
    ["no trailer", (b) => b.replace(/x-amz-checksum-crc32c[^]*$/, "\r\n"), "MalformedTrailerError"],
  ])("a signed trailer with %s is refused", async (_, change, code) => {
    expect((await outcome(change(TRAILER_BODY), `${SIGNED}-TRAILER`, trailerHeaders, await trailerSeed())).code).toBe(code);
  });
});

describe("unsigned chunks with a trailer", () => {
  const MODE = "STREAMING-UNSIGNED-PAYLOAD-TRAILER";
  const headers = { "x-amz-trailer": "x-amz-checksum-crc32", "x-amz-decoded-content-length": "5", "x-amz-sdk-checksum-algorithm": "CRC32" };
  const { value } = checksumOf("crc32", new TextEncoder().encode("hello"));

  test("the checksum is verified against the data", async () => {
    expect(await outcome(`2\r\nhe\r\n3\r\nllo\r\n0\r\nx-amz-checksum-crc32:${value}\r\n\r\n`, MODE, headers))
      .toEqual({ text: "hello", code: null, checksum: { algorithm: "crc32", value } });
    expect(await outcome(`5\r\nhellO\r\n0\r\nx-amz-checksum-crc32:${value}\r\n\r\n`, MODE, headers)).toMatchObject({ code: "BadDigest" });
  });

  test("an empty body still needs its trailer to agree", async () => {
    const empty = { ...headers, "x-amz-decoded-content-length": "0" };
    expect((await outcome("0\r\nx-amz-checksum-crc32:AAAAAA==\r\n\r\n", MODE, empty)).code).toBeNull();
    expect((await outcome(`0\r\nx-amz-checksum-crc32:${value}\r\n\r\n`, MODE, empty)).code).toBe("BadDigest");
  });

  test.each<[string, Record<string, string>, string]>([
    ["no trailer header", { "x-amz-trailer": undefined as never }, "InvalidRequest"],
    ["a trailer that is no checksum", { "x-amz-trailer": "x-amz-meta-a" }, "InvalidRequest"],
    ["another algorithm named", { "x-amz-sdk-checksum-algorithm": "SHA256" }, "InvalidRequest"],
    ["a checksum header beside the trailer", { "x-amz-checksum-crc32": value }, "InvalidRequest"],
    ["no decoded length", { "x-amz-decoded-content-length": undefined as never }, "MissingContentLength"],
  ])("%s is refused", async (_, over, code) => {
    const all = Object.fromEntries(Object.entries({ ...headers, ...over }).filter(([, v]) => v !== undefined));
    expect((await outcome(`5\r\nhello\r\n0\r\nx-amz-checksum-crc32:${value}\r\n\r\n`, MODE, all)).code).toBe(code);
  });
});

describe("whole bodies", () => {
  const sha = createHash("sha256").update("hello").digest("hex");
  const md5 = createHash("md5").update("hello").digest("base64");

  test("a hashed body passes, and another one is refused before its last bytes", async () => {
    expect(await outcome("hello", sha)).toMatchObject({ text: "hello", code: null });
    expect(await outcome("hellO", sha)).toEqual({ text: "", code: "XAmzContentSHA256Mismatch", checksum: null });
  });

  test.each(["crc32", "crc32c", "crc64nvme", "sha1", "sha256"] as const)("a %s header is verified", async (algorithm) => {
    const sum = checksumOf(algorithm, new TextEncoder().encode("hello"));
    const headers = { [`x-amz-checksum-${algorithm}`]: sum.value };
    expect(await outcome("hello", "UNSIGNED-PAYLOAD", headers)).toEqual({ text: "hello", code: null, checksum: sum });
    expect((await outcome("hellO", "UNSIGNED-PAYLOAD", headers)).code).toBe("BadDigest");
  });

  test.each<[string, string, Record<string, string>, string]>([
    ["a wrong Content-MD5", "hellO", { "content-md5": md5 }, "BadDigest"],
    ["a malformed Content-MD5", "hello", { "content-md5": "zz" }, "InvalidDigest"],
    ["a malformed checksum", "hello", { "x-amz-checksum-crc32": "zz" }, "InvalidRequest"],
    ["two checksums", "hello", { "x-amz-checksum-crc32": "AAAAAA==", "x-amz-checksum-crc32c": "AAAAAA==" }, "InvalidRequest"],
    ["an algorithm with no checksum", "hello", { "x-amz-sdk-checksum-algorithm": "CRC32" }, "InvalidRequest"],
    ["a longer length than the body", "hello", { "content-length": "6" }, "IncompleteBody"],
    ["a shorter length than the body", "hello", { "content-length": "4" }, "IncompleteBody"],
    ["a trailer with no chunks", "hello", { "x-amz-trailer": "x-amz-checksum-crc32" }, "InvalidRequest"],
    ["too long a body", "hello", { "content-length": String(MAX_OBJECT_BYTES + 1) }, "EntityTooLarge"],
  ])("%s is refused", async (_, text, headers, code) => {
    expect((await outcome(text, "UNSIGNED-PAYLOAD", headers)).code).toBe(code);
  });

  test("an unknown payload type is refused, and so is a chunked body on a presigned URL", async () => {
    expect((await outcome("hello", "STREAMING-AWS4-ECDSA-P256-SHA256-PAYLOAD")).code).toBe("InvalidArgument");
    expect((await outcome(SIGNED_BODY, SIGNED, {}, { presigned: true })).code).toBe("InvalidRequest");
  });

  test("a small body is read whole or refused", async () => {
    const read = async (text: string, max: number, payload = sha) => {
      const { request, auth } = await open(text, payload);
      const got = await readBody(request, auth, max);
      return got.ok ? new TextDecoder().decode(got.value) : got.error.code;
    };
    expect(await read("hello", 5)).toBe("hello");
    expect(await read("hello", 4)).toBe("MaxMessageLengthExceeded");
    expect(await read("hellO", 5)).toBe("XAmzContentSHA256Mismatch");
  });

  test("an operation without a body refuses one", async () => {
    const { auth } = await open("", createHash("sha256").digest("hex"));
    const request = (length?: string) => new Request("https://s3.example.test/", { headers: length ? { "Content-Length": length } : {} });
    expect(bodyless(request(), auth)).toBeNull();
    expect(bodyless(request("3"), auth)?.code).toBe("InvalidRequest");
    expect(bodyless(request(), { ...auth, payload: sha })?.code).toBe("XAmzContentSHA256Mismatch");
  });
});

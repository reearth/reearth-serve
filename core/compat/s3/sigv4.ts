/**
 * AWS Signature Version 4 for S3 (ADR-019 section 4): the text a request
 * signs, and the signatures over it, its chunks and its trailer.
 */

import { hexOf } from "../hash";
import { canonicalQuery, encodePath, uriDecode, type QueryPair } from "./uri";

export const ALGORITHM = "AWS4-HMAC-SHA256";
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const SIGNATURE_PARAM = "X-Amz-Signature";

const utf8 = new TextEncoder();

export type SigningScope = { date: string; region: string };

export type RequestToSign = {
  method: string;
  /** As received, still escaped. */
  rawPath: string;
  query: readonly QueryPair[];
  /** By lower-case name, `host` included. */
  header(name: string): string | null;
};

export const scopeText = ({ date, region }: SigningScope) => `${date}/${region}/s3/aws4_request`;

async function sha256Hex(text: string): Promise<string> {
  return hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
}

async function hmac(key: Uint8Array<ArrayBuffer>, text: string): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, utf8.encode(text)));
}

/**
 * The received path decoded once and escaped the way S3 escapes it, so an
 * escape the client wrote in lower case, left out or did not need signs the
 * same. Null when it does not decode.
 */
export function canonicalPath(rawPath: string): string | null {
  const path = uriDecode(rawPath);
  return path === null ? null : encodePath(path);
}

export function canonicalRequest(request: RequestToSign, signedHeaders: readonly string[], payload: string): string | null {
  const path = canonicalPath(request.rawPath);
  if (path === null) return null;
  const headers = signedHeaders.map((name) => `${name}:${(request.header(name) ?? "").trim().replace(/ {2,}/g, " ")}\n`);
  const query = canonicalQuery(request.query.filter(([name]) => name !== SIGNATURE_PARAM));
  return [request.method, path, query, headers.join(""), signedHeaders.join(";"), payload].join("\n");
}

/** Signs with the key one secret gives for one date and region. */
export type Signer = {
  request(canonical: string): Promise<string>;
  chunk(previous: string, sha256: string): Promise<string>;
  trailer(previous: string, sha256: string): Promise<string>;
};

export async function signerOf(secretAccessKey: string, timestamp: string, scope: SigningScope): Promise<Signer> {
  let raw: Uint8Array<ArrayBuffer> = utf8.encode(`AWS4${secretAccessKey}`);
  for (const step of [scope.date, scope.region, "s3", "aws4_request"]) raw = await hmac(raw, step);
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sign = async (algorithm: string, ...rest: string[]) => {
    const text = [algorithm, timestamp, scopeText(scope), ...rest].join("\n");
    return hexOf(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(text))));
  };
  return {
    request: async (canonical) => sign(ALGORITHM, await sha256Hex(canonical)),
    chunk: (previous, sha256) => sign(`${ALGORITHM}-PAYLOAD`, previous, EMPTY_SHA256, sha256),
    trailer: (previous, sha256) => sign(`${ALGORITHM}-TRAILER`, previous, sha256),
  };
}

/** `20130524T000000Z` in epoch milliseconds, or null when it is no such time. */
export function parseTimestamp(text: string): number | null {
  const match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(text);
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
  const at = Date.parse(iso);
  return Number.isNaN(at) || new Date(at).toISOString() !== iso ? null : at;
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;

  /** The worked examples of the Amazon S3 API reference, with the example key it publishes. */
  describe("the published S3 examples", () => {
    const TIMESTAMP = "20130524T000000Z";
    const scope = { date: "20130524", region: "us-east-1" };
    const signer = () => signerOf("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", TIMESTAMP, scope);
    const signature = async (
      method: string, rawPath: string, query: QueryPair[], headers: Record<string, string>, payload: string, host = "examplebucket.s3.amazonaws.com",
    ) => {
      const signed = Object.keys(headers).concat("host").sort();
      const header = (name: string) => (name === "host" ? host : headers[name] ?? null);
      return (await signer()).request(canonicalRequest({ method, rawPath, query, header }, signed, payload)!);
    };
    const dated = { "x-amz-content-sha256": EMPTY_SHA256, "x-amz-date": TIMESTAMP };

    test("GET Object with a Range", async () => {
      expect(await signature("GET", "/test.txt", [], { ...dated, range: "bytes=0-9" }, EMPTY_SHA256))
        .toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    });

    test("PUT Object, whose key needs an escape", async () => {
      const payload = "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072";
      const headers = {
        date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-content-sha256": payload, "x-amz-date": TIMESTAMP, "x-amz-storage-class": "REDUCED_REDUNDANCY",
      };
      for (const path of ["/test$file.text", "/test%24file.text"]) {
        expect(await signature("PUT", path, [], headers, payload)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
      }
    });

    test("GET Bucket lifecycle and List Objects", async () => {
      expect(await signature("GET", "/", [["lifecycle", ""]], dated, EMPTY_SHA256))
        .toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
      expect(await signature("GET", "/", [["prefix", "J"], ["max-keys", "2"]], dated, EMPTY_SHA256))
        .toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
    });

    test("a presigned GET", async () => {
      const query: QueryPair[] = [
        ["X-Amz-Algorithm", ALGORITHM], ["X-Amz-Credential", `AKIAIOSFODNN7EXAMPLE/${scopeText(scope)}`],
        ["X-Amz-Date", TIMESTAMP], ["X-Amz-Expires", "86400"], ["X-Amz-SignedHeaders", "host"], [SIGNATURE_PARAM, "left out"],
      ];
      expect(await signature("GET", "/test.txt", query, {}, "UNSIGNED-PAYLOAD"))
        .toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
    });

    test("a chunked upload's seed and chunks", async () => {
      const headers = {
        "content-encoding": "aws-chunked", "content-length": "66824", "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        "x-amz-date": TIMESTAMP, "x-amz-decoded-content-length": "66560", "x-amz-storage-class": "REDUCED_REDUNDANCY",
      };
      const seed = await signature(
        "PUT", "/examplebucket/chunkObject.txt", [], headers, "STREAMING-AWS4-HMAC-SHA256-PAYLOAD", "s3.amazonaws.com",
      );
      expect(seed).toBe("4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9");
      const s = await signer();
      const first = await s.chunk(seed, await sha256Hex("a".repeat(65536)));
      expect(first).toBe("ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648");
      const second = await s.chunk(first, await sha256Hex("a".repeat(1024)));
      expect(second).toBe("0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497");
      expect(await s.chunk(second, EMPTY_SHA256)).toBe("b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9");
    });
  });

  test("the canonical path decodes each escape once", () => {
    expect(canonicalPath("/b/a%2fb/c d/%C3%A9/é/%2520/~")).toBe("/b/a/b/c%20d/%C3%A9/%C3%A9/%2520/~");
    expect(canonicalPath("/b/%zz")).toBeNull();
  });

  test("a timestamp is one exact form of a real time", () => {
    expect(parseTimestamp("20130524T000000Z")).toBe(Date.UTC(2013, 4, 24));
    for (const bad of ["20130524T000000", "20130230T000000Z", "20130524T240000Z", "2013-05-24T00:00:00Z", ""]) {
      expect(parseTimestamp(bad)).toBeNull();
    }
  });
}

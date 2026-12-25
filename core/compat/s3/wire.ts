import { contentHeaders } from "../../file/disposition";
import { readStoredType } from "../../file/media-type";
import type { Checksum } from "../checksum";
import { base64Of, crc32cBase64, hexOf } from "../hash";
import type { ListPage } from "../layer";
import type { ObjectInfo } from "../model";
import type { UploadPart } from "../parts";
import { etagOf } from "./conditions";
import { encodePath } from "./uri";
import { element, s3Document } from "./xml";

export const USER_META_PREFIX = "x-amz-meta-";

export const quoted = (etag: string) => `"${etag}"`;
export const partTag = (part: UploadPart) => quoted(hexOf(part.md5));

export function xmlResponse(xml: string, headers: Record<string, string> = {}): Response {
  return new Response(xml, { headers: { "Content-Type": "application/xml", "Cache-Control": "no-store", ...headers } });
}

export function checksumHeaders(checksum: Checksum | null): Record<string, string> {
  return checksum ? { [`x-amz-checksum-${checksum.algorithm}`]: checksum.value } : {};
}

function checksumElement(checksum: Checksum | null): string {
  return checksum ? element(`Checksum${checksum.algorithm.toUpperCase()}`, checksum.value) : "";
}

/** S3 sends a value that is not ASCII as an RFC 2047 word, and counts the names it cannot send. */
function userMetaHeaders(userMeta: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  let missing = 0;
  for (const [name, value] of Object.entries(userMeta)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) missing++;
    else headers[`${USER_META_PREFIX}${name.toLowerCase()}`] = /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${base64Of(new TextEncoder().encode(value))}?=`;
  }
  return missing > 0 ? { ...headers, "x-amz-missing-meta": String(missing) } : headers;
}

export type ReadOverrides = { contentType: string | null; headers: Record<string, string> };

/**
 * The headers of a read. The bytes go out as stored, so a proxy must not
 * transform them, and a type a browser could run is an attachment, as on the
 * other delivery routes.
 */
export function readHeaders(info: ObjectInfo, overrides: ReadOverrides = { contentType: null, headers: {} }): Record<string, string> {
  const filename = info.key.split("/").filter(Boolean).pop() ?? "object";
  return {
    ...contentHeaders(readStoredType(overrides.contentType ?? info.contentType), filename, false),
    "Cache-Control": "private, no-cache, no-transform",
    "Accept-Ranges": "bytes",
    ETag: quoted(etagOf(info)),
    "Last-Modified": info.updated.toUTCString(),
    "X-Content-Type-Options": "nosniff",
    ...(info.contentEncoding && { "Content-Encoding": info.contentEncoding }),
    ...userMetaHeaders(info.userMeta),
    ...overrides.headers,
  };
}

export function wholeChecksumHeaders(info: ObjectInfo): Record<string, string> {
  return info.hashes ? { "x-amz-checksum-crc32c": crc32cBase64(info.hashes.crc32c), "x-amz-checksum-type": "FULL_OBJECT" } : {};
}

export type Listing = {
  bucket: string;
  prefix: string;
  delimiter: string | null;
  maxKeys: number;
  startAfter: string | null;
  token: string | null;
  urlEncoded: boolean;
};

export function listDocument(page: ListPage, listing: Listing): string {
  const name = (text: string) => (listing.urlEncoded ? encodePath(text) : text);
  const contents = page.objects.map((info) => `<Contents>${element("Key", name(info.key))}${element("LastModified", info.updated.toISOString())}`
    + `${element("ETag", quoted(etagOf(info)))}${element("Size", info.size)}${element("StorageClass", "STANDARD")}</Contents>`);
  const prefixes = page.prefixes.map((prefix) => `<CommonPrefixes>${element("Prefix", name(prefix))}</CommonPrefixes>`);
  return s3Document("ListBucketResult", [
    element("Name", listing.bucket),
    element("Prefix", name(listing.prefix)),
    listing.delimiter !== null ? element("Delimiter", name(listing.delimiter)) : "",
    element("MaxKeys", listing.maxKeys),
    listing.urlEncoded ? element("EncodingType", "url") : "",
    element("KeyCount", page.objects.length + page.prefixes.length),
    element("IsTruncated", page.nextPageToken !== null),
    listing.token !== null ? element("ContinuationToken", listing.token) : "",
    page.nextPageToken !== null ? element("NextContinuationToken", page.nextPageToken) : "",
    listing.startAfter !== null ? element("StartAfter", name(listing.startAfter)) : "",
    ...contents,
    ...prefixes,
  ].join(""));
}

export function copyDocument(root: "CopyObjectResult" | "CopyPartResult", etag: string, at: Date): string {
  return s3Document(root, `${element("LastModified", at.toISOString())}${element("ETag", etag)}`);
}

export type PartsPage = { bucket: string; key: string; uploadId: string; after: number; limit: number; more: boolean; urlEncoded: boolean };

export function partsDocument(parts: UploadPart[], { bucket, key, uploadId, after, limit, more, urlEncoded }: PartsPage): string {
  return s3Document("ListPartsResult", [
    element("Bucket", bucket), element("Key", urlEncoded ? encodePath(key) : key), element("UploadId", uploadId),
    urlEncoded ? element("EncodingType", "url") : "",
    element("StorageClass", "STANDARD"), element("PartNumberMarker", after),
    element("NextPartNumberMarker", parts[parts.length - 1]?.partNumber ?? after),
    element("MaxParts", limit), element("IsTruncated", more),
    ...parts.map((part) => `<Part>${element("PartNumber", part.partNumber)}${element("LastModified", new Date(part.uploadedAt).toISOString())}`
      + `${element("ETag", partTag(part))}${element("Size", part.size)}${checksumElement(part.checksum)}</Part>`),
  ].join(""));
}

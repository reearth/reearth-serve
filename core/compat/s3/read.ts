import { MAX_DECODED_BEFORE_RANGE } from "../../file/handler";
import { parseMediaType } from "../../file/media-type";
import { parseRange, resolveRange } from "../../file/stream";
import { MAX_LIST_RESULTS, type ListQuery } from "../list";
import type { ObjectLayer } from "../layer";
import type { ObjectInfo, ObjectKey } from "../model";
import { openBytes } from "../part";
import type { AuthenticatedRequest } from "./auth";
import { conditionsOf, etagOf, evaluate, strongMatch } from "./conditions";
import { refuse, s3Error, s3ErrorOf, unsupported, type S3Error, type S3Result } from "./errors";
import type { QueryPair } from "./uri";
import { listDocument, readHeaders, wholeChecksumHeaders, xmlResponse, type ReadOverrides } from "./wire";

export const queryValue = (query: readonly QueryPair[], name: string): string | null => query.find(([n]) => n === name)?.[1] ?? null;

const PRINTABLE = /^[\x20-\x7e]+$/;

/**
 * A signer may rename a download or label its type. The type still decides
 * whether a browser may show it, so an override cannot make a script render.
 */
function overridesOf(info: ObjectInfo, query: readonly QueryPair[]): S3Result<ReadOverrides> {
  const [type, disposition, language, cacheControl, expires] = [
    "response-content-type", "response-content-disposition", "response-content-language", "response-cache-control", "response-expires",
  ].map((name) => queryValue(query, name));
  if ([type, disposition, language, cacheControl, expires].some((value) => value !== null && !PRINTABLE.test(value))) {
    return refuse("InvalidArgument", "A response-* parameter must be printable ASCII.");
  }
  if (type !== null && !parseMediaType(type)) return refuse("InvalidArgument", "response-content-type is not a media type.");
  const headers: Record<string, string> = {};
  if (disposition !== null) {
    const shown = readHeaders(info, { contentType: type, headers: {} })["Content-Disposition"].startsWith("inline");
    if (!/^(inline|attachment)\s*(;.*)?$/i.test(disposition)) return refuse("InvalidArgument", "response-content-disposition must be inline or attachment.");
    if (/^inline/i.test(disposition) && !shown) return refuse("InvalidArgument", "An object of this type is only sent as an attachment.");
    headers["Content-Disposition"] = disposition;
  }
  if (language !== null) headers["Content-Language"] = language;
  if (cacheControl !== null) headers["Cache-Control"] = `${cacheControl}, no-transform`;
  if (expires !== null) headers.Expires = expires;
  return { ok: true, value: { contentType: type, headers } };
}

/** GetObject and HeadObject: the stored bytes, never decoded for the client. */
export async function readObject(
  layer: ObjectLayer, request: Request, { header, query, presigned }: AuthenticatedRequest, bucket: string, key: ObjectKey,
): Promise<Response | S3Error> {
  const opened = await layer.open(bucket, key);
  if (!opened.ok) return s3ErrorOf(opened.error);
  const { info } = opened.value;
  const overrides = overridesOf(info, query);
  if (!overrides.ok) return overrides.error;
  const described = readHeaders(info, overrides.value);
  const verdict = evaluate(conditionsOf(header), info);
  if (verdict === "precondition_failed") return s3Error("PreconditionFailed");
  if (verdict === "not_modified") {
    const { ETag, "Last-Modified": modified, "Cache-Control": cache } = described;
    return new Response(null, { status: 304, headers: { ETag, "Last-Modified": modified, "Cache-Control": cache } });
  }
  const ifRange = header("if-range");
  const range = resolveRange(ifRange === null || strongMatch(ifRange, etagOf(info)) ? parseRange(header("range") ?? undefined) : null, info.size);
  if (range.kind === "unsatisfiable") return s3Error("InvalidRange");
  const part = range.kind === "part" ? range : null;
  const initOf = (sent: typeof part): ResponseInit => ({
    status: sent ? 206 : 200,
    headers: {
      ...described,
      "Content-Length": String(sent?.length ?? info.size),
      ...(sent && { "Content-Range": `bytes ${sent.offset}-${sent.offset + sent.length - 1}/${info.size}` }),
      ...(!sent && header("x-amz-checksum-mode")?.toUpperCase() === "ENABLED" && wholeChecksumHeaders(info)),
    },
  });
  // A presigned URL works for anyone who has the link, so it is bounded like a public read.
  // `HEAD` answers as `GET` does, so it opens the object only where that bound can apply.
  if (request.method === "HEAD" && !(presigned && part)) return new Response(null, initOf(part));
  let file = await openBytes(opened.value, part, presigned ? MAX_DECODED_BEFORE_RANGE : Infinity);
  const sent = file === "too_far" ? null : part;
  if (file === "too_far") {
    if (request.method === "HEAD") return new Response(null, initOf(null));
    file = await openBytes(opened.value, null);
  }
  if (!file) return s3Error("NoSuchKey");
  if ("refused" in file) return file.refused === 502 ? s3Error("ServiceUnavailable") : unsupported("reading this object");
  if (request.method === "HEAD") {
    await file.body.cancel().catch(() => undefined);
    return new Response(null, initOf(sent));
  }
  return new Response(file.body as ReadableStream<Uint8Array>, { ...initOf(sent), encodeBody: "manual" } as ResponseInit);
}

export type ListRequest = { query: ListQuery; page: Omit<Parameters<typeof listDocument>[1], "bucket"> };

export function parseCount(raw: string | null, fallback: number): number | null {
  if (raw === null || raw === "") return fallback;
  return /^\d{1,9}$/.test(raw) ? Math.min(Number(raw), fallback) : null;
}

export function urlEncodingOf(query: readonly QueryPair[]): S3Result<boolean> {
  const encoding = queryValue(query, "encoding-type");
  if (encoding !== null && encoding !== "url") return refuse("InvalidArgument", "Invalid Encoding Method specified in Request.");
  return { ok: true, value: encoding === "url" };
}

function listRequestOf(query: readonly QueryPair[]): S3Result<ListRequest> {
  const get = (name: string) => queryValue(query, name);
  if (get("list-type") !== "2") return { ok: false, error: unsupported("list-type other than 2") };
  if (get("fetch-owner") === "true") return { ok: false, error: unsupported("fetch-owner") };
  const delimiter = get("delimiter") || null;
  if (delimiter !== null && delimiter !== "/") return { ok: false, error: unsupported("a delimiter other than /") };
  const encoded = urlEncodingOf(query);
  if (!encoded.ok) return encoded;
  const maxKeys = parseCount(get("max-keys"), MAX_LIST_RESULTS);
  if (maxKeys === null) return refuse("InvalidArgument", "max-keys is not a number.");
  const token = get("continuation-token");
  if (token === "") return refuse("InvalidArgument", "The continuation token provided is incorrect.");
  const prefix = get("prefix") ?? "";
  const startAfter = get("start-after") || null;
  return {
    ok: true,
    value: {
      query: {
        prefix, delimiter, pageToken: token, endOffset: null, maxResults: Math.max(maxKeys, 1),
        // The listing starts at an offset, and the next key a client can write after `k` starts with `k` and U+0001.
        startOffset: startAfter === null ? null : `${startAfter}\u0001`,
      },
      page: { prefix, delimiter, maxKeys, startAfter, token, urlEncoded: encoded.value },
    },
  };
}

export async function listObjects(layer: ObjectLayer, { query }: AuthenticatedRequest, bucket: string): Promise<Response | S3Error> {
  const asked = listRequestOf(query);
  if (!asked.ok) return asked.error;
  const listed = await layer.list(bucket, asked.value.query);
  if (!listed.ok) return s3ErrorOf(listed.error);
  const page = asked.value.page.maxKeys === 0 ? { objects: [], prefixes: [], nextPageToken: null } : listed.value;
  return xmlResponse(listDocument(page, { ...asked.value.page, bucket }));
}

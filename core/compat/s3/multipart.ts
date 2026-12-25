import { CHECKSUM_ALGORITHMS, parseChecksum, type Checksum } from "../checksum";
import { authorizeBucket, type ObjectLayer, type ObjectLayerDeps } from "../layer";
import {
  MAX_PART_NUMBER, type CompletedPart, type MultipartUploads, type UploadTarget, type WholeChecksum,
} from "../multipart";
import type { SourceRange } from "../copy";
import type { AuthenticatedRequest } from "./auth";
import { etagOf } from "./conditions";
import { refuse, s3Error, s3ErrorOf, type S3Error, type S3Result } from "./errors";
import { CHECKSUM_HEADERS, openBody, readBody } from "./payload";
import { parseCount, queryValue, urlEncodingOf } from "./read";
import { encodePath } from "./uri";
import { checksumHeaders, copyDocument, partsDocument, partTag, quoted, xmlResponse } from "./wire";
import { attributesOf, consuming, copyAdmission, copySourceOf, MAX_XML_BYTES, writeCondition, type Target } from "./write";
import { element, parseXml, recordOf, s3Document } from "./xml";

const MAX_LISTED_PARTS = 1000;

const algorithmOf = (name: string) => CHECKSUM_ALGORITHMS.find((a) => a === name.toLowerCase()) ?? null;

function targetOf({ query }: AuthenticatedRequest, target: Target): UploadTarget {
  return { ...target, uploadId: queryValue(query, "uploadId") ?? "" };
}

export async function createUpload(uploads: MultipartUploads, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const attributes = attributesOf(auth);
  if (!attributes.ok) return attributes.error;
  const [algorithm, type] = [auth.header("x-amz-checksum-algorithm"), auth.header("x-amz-checksum-type")];
  if (algorithm !== null && !algorithmOf(algorithm)) return s3Error("InvalidRequest", "Checksum algorithm provided is unsupported.");
  if (type !== null && type !== "COMPOSITE" && type !== "FULL_OBJECT") return s3Error("InvalidRequest", "The checksum type is unsupported.");
  const made = await uploads.create(target.bucket, target.key, { ...attributes.value, ifGenerationMatch: null });
  if (!made.ok) return s3ErrorOf(made.error);
  return xmlResponse(
    s3Document("InitiateMultipartUploadResult", `${element("Bucket", target.bucket)}${element("Key", target.key)}${element("UploadId", made.value)}`),
    { ...(algorithm && { "x-amz-checksum-algorithm": algorithm.toUpperCase() }), ...(type && { "x-amz-checksum-type": type }) },
  );
}

function partNumberOf({ query }: AuthenticatedRequest): S3Result<number> {
  const raw = queryValue(query, "partNumber") ?? "";
  const number = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  return number >= 1 && number <= MAX_PART_NUMBER ? { ok: true, value: number }
    : refuse("InvalidArgument", `Part number must be an integer between 1 and ${MAX_PART_NUMBER}, inclusive.`);
}

export async function uploadPart(uploads: MultipartUploads, request: Request, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const number = partNumberOf(auth);
  if (!number.ok) return number.error;
  const body = await openBody(request, auth);
  if (!body.ok) return body.error;
  const stored = await consuming(body.value, () => uploads.putPart(targetOf(auth, target), number.value, body.value));
  if (!stored.ok) return stored.error;
  return new Response(null, { headers: { ETag: partTag(stored.value), "Cache-Control": "no-store", ...checksumHeaders(stored.value.checksum) } });
}

function sourceRangeOf(raw: string | null): S3Result<SourceRange | null> {
  if (raw === null) return { ok: true, value: null };
  const match = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(raw);
  if (!match || Number(match[2]) < Number(match[1])) {
    return refuse("InvalidArgument", "The x-amz-copy-source-range value must be of the form bytes=first-last.");
  }
  return { ok: true, value: { first: Number(match[1]), last: Number(match[2]) } };
}

export async function uploadPartCopy(uploads: MultipartUploads, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const number = partNumberOf(auth);
  if (!number.ok) return number.error;
  const source = copySourceOf(auth.header);
  if (!source.ok) return source.error;
  const range = sourceRangeOf(auth.header("x-amz-copy-source-range"));
  if (!range.ok) return range.error;
  const copied = await uploads.copyPart(targetOf(auth, target), number.value, source.value, copyAdmission(auth.header), range.value);
  if (!copied.ok) return s3ErrorOf(copied.error);
  return xmlResponse(copyDocument("CopyPartResult", partTag(copied.value), new Date(copied.value.uploadedAt)));
}

export async function listParts(uploads: MultipartUploads, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const limit = parseCount(queryValue(auth.query, "max-parts"), MAX_LISTED_PARTS);
  const after = parseCount(queryValue(auth.query, "part-number-marker") || "0", MAX_PART_NUMBER);
  if (limit === null || after === null) return s3Error("InvalidArgument", "max-parts and part-number-marker must be numbers.");
  const encoded = urlEncodingOf(auth.query);
  if (!encoded.ok) return encoded.error;
  const upload = targetOf(auth, target);
  const listed = await uploads.listParts(upload, after, limit);
  if (!listed.ok) return s3ErrorOf(listed.error);
  const { parts, more } = listed.value;
  return xmlResponse(partsDocument(parts, { ...upload, after, limit, more: more && limit > 0, urlEncoded: encoded.value }));
}

function completedPart(record: Partial<Record<string, string>>): CompletedPart | null {
  const { PartNumber, ETag } = record;
  const sums = CHECKSUM_ALGORITHMS.flatMap((algorithm) => {
    const value = record[`Checksum${algorithm.toUpperCase()}`];
    return value === undefined ? [] : [parseChecksum(algorithm, value.trim())];
  });
  if (!PartNumber || !/^\s*\d{1,5}\s*$/.test(PartNumber) || ETag === undefined || sums.length > 1 || sums.includes(null)) return null;
  return { partNumber: Number(PartNumber), md5: ETag.trim().replace(/^"(.*)"$/, "$1").toLowerCase(), checksum: sums[0] ?? null };
}

function completedPartsOf(bytes: Uint8Array): S3Result<CompletedPart[]> {
  const root = parseXml(bytes, MAX_PART_NUMBER * 4 + 1);
  if (root?.name !== "CompleteMultipartUpload" || root.children.length === 0) return refuse("MalformedXML");
  const parts: CompletedPart[] = [];
  for (const child of root.children) {
    const record = child.name === "Part"
      ? recordOf(child, ["PartNumber", "ETag", ...CHECKSUM_ALGORITHMS.map((a) => `Checksum${a.toUpperCase()}`)]) : null;
    const part = record && completedPart(record);
    if (!part) return refuse("MalformedXML");
    if (parts.length > 0 && parts[parts.length - 1].partNumber >= part.partNumber) return refuse("InvalidPartOrder");
    parts.push(part);
  }
  return { ok: true, value: parts };
}

/** A composite value is a digest of the parts' digests, followed by `-` and their number. */
function wholeChecksumOf(header: AuthenticatedRequest["header"]): S3Result<WholeChecksum | null> {
  const type = header("x-amz-checksum-type");
  if (type !== null && type !== "COMPOSITE" && type !== "FULL_OBJECT") return refuse("InvalidRequest", "The checksum type is unsupported.");
  const given = CHECKSUM_ALGORITHMS.flatMap((algorithm) => {
    const value = header(`x-amz-checksum-${algorithm}`);
    return value === null ? [] : [{ algorithm, value }];
  });
  if (given.length === 0) return { ok: true, value: null };
  const [{ algorithm, value }] = given;
  const composite = /^(.+)-(\d{1,5})$/.exec(value);
  const checksum: Checksum | null = parseChecksum(algorithm, composite?.[1] ?? value);
  if (given.length > 1 || !checksum || (type !== null && (type === "COMPOSITE") !== (composite !== null))) {
    return refuse("InvalidRequest", "The checksum of the whole object is invalid, or is not of the given type.");
  }
  return { ok: true, value: composite ? { kind: "composite", checksum, parts: Number(composite[2]) } : { kind: "object", checksum } };
}

export async function completeUpload(
  deps: ObjectLayerDeps, uploads: MultipartUploads, layer: ObjectLayer, request: Request, auth: AuthenticatedRequest, target: Target, origin: string,
): Promise<Response | S3Error> {
  const authorized = await authorizeBucket(deps, auth.service, target.bucket, "create_asset");
  if (!authorized.ok) {
    await request.body?.cancel().catch(() => undefined);
    return s3ErrorOf(authorized.error);
  }
  // Here the checksum headers are of the finished object, not of the request's body.
  const ofBody = { ...auth, header: (name: string) => (CHECKSUM_HEADERS.includes(name) ? null : auth.header(name)) };
  const body = await readBody(request, ofBody, MAX_XML_BYTES);
  if (!body.ok) return body.error;
  const parts = completedPartsOf(body.value);
  if (!parts.ok) return parts.error;
  const checksum = wholeChecksumOf(auth.header);
  if (!checksum.ok) return checksum.error;
  const size = auth.header("x-amz-mp-object-size");
  if (size !== null && !/^\d{1,15}$/.test(size)) return s3Error("InvalidRequest", "x-amz-mp-object-size is not a number.");
  const completed = await uploads.complete(targetOf(auth, target), {
    parts: parts.value, size: size === null ? null : Number(size), checksum: checksum.value,
    condition: () => writeCondition(layer, target, auth.header),
  });
  if (!completed.ok) return s3ErrorOf(completed.error);
  return xmlResponse(s3Document("CompleteMultipartUploadResult", [
    element("Location", `${origin}/${target.bucket}/${encodePath(target.key)}`),
    element("Bucket", target.bucket), element("Key", target.key), element("ETag", quoted(etagOf(completed.value))),
  ].join("")));
}

export async function abortUpload(uploads: MultipartUploads, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const aborted = await uploads.abort(targetOf(auth, target));
  return aborted.ok ? new Response(null, { status: 204 }) : s3ErrorOf(aborted.error);
}

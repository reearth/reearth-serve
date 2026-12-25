import { authorizeBucket, currentService, objectLayer, type ObjectLayer, type ObjectLayerDeps } from "../layer";
import { attributesRefusal } from "../attributes";
import { copyObject, type Admission, type CopyMetadata, type ObjectName } from "../copy";
import { parseObjectKey, type ObjectAccess, type ObjectKey, type PutMeta, type Result } from "../model";
import type { AuthenticatedRequest } from "./auth";
import { conditionsOf, etagOf, evaluate, strongMatch } from "./conditions";
import { refuse, s3Error, s3ErrorOf, unsupported, type S3Error, type S3Result } from "./errors";
import { openBody, readBody, type S3Body } from "./payload";
import { uriDecode } from "./uri";
import { checksumHeaders, copyDocument, quoted, USER_META_PREFIX, xmlResponse } from "./wire";
import { element, parseXml, recordOf, s3Document } from "./xml";

export type Target = { bucket: string; key: ObjectKey };

const ACLS: Record<string, ObjectAccess> = {
  "public-read": "public", private: "restricted", "bucket-owner-read": "restricted", "bucket-owner-full-control": "restricted",
};

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

export const MAX_XML_BYTES = 2 * 1024 * 1024;

type Header = AuthenticatedRequest["header"];

function accessOf(header: Header): S3Result<ObjectAccess | null> {
  const acl = header("x-amz-acl");
  if (acl === null) return { ok: true, value: null };
  return Object.hasOwn(ACLS, acl) ? { ok: true, value: ACLS[acl] } : refuse("InvalidArgument", `Unsupported x-amz-acl: ${acl}.`);
}

function metadataOf({ header, amzHeaders }: AuthenticatedRequest): CopyMetadata {
  const encoding = (header("content-encoding") ?? "").split(",").map((e) => e.trim()).filter((e) => e !== "" && e.toLowerCase() !== "aws-chunked");
  const names = amzHeaders.filter((name) => name.startsWith(USER_META_PREFIX));
  return {
    contentType: header("content-type") || DEFAULT_CONTENT_TYPE,
    contentEncoding: encoding.length > 0 ? encoding.join(", ") : null,
    userMeta: Object.fromEntries(names.map((name) => [name.slice(USER_META_PREFIX.length), header(name) ?? ""])),
  };
}

/** What a write says about the object apart from its bytes and its conditions. */
export function attributesOf(auth: AuthenticatedRequest): S3Result<CopyMetadata & { access: ObjectAccess | null }> {
  const storageClass = auth.header("x-amz-storage-class");
  if (storageClass !== null && storageClass !== "STANDARD") return { ok: false, error: unsupported(`the ${storageClass} storage class`) };
  const access = accessOf(auth.header);
  if (!access.ok) return access;
  const metadata = metadataOf(auth);
  const refused = attributesRefusal(metadata);
  return refused ? refuse("InvalidArgument", refused) : { ok: true, value: { ...metadata, access: access.value } };
}

/** The generation a write's `If-Match` or `If-None-Match` holds the key to. */
export async function writeCondition(layer: ObjectLayer, { bucket, key }: Target, header: Header): Promise<Result<number | null>> {
  const { ifMatch, ifNoneMatch } = conditionsOf(header);
  if (ifNoneMatch !== null) {
    if (ifMatch !== null || ifNoneMatch.trim() !== "*") {
      return { ok: false, error: { code: "not_implemented", what: "If-None-Match other than * on a write" } };
    }
    return { ok: true, value: 0 };
  }
  if (ifMatch === null) return { ok: true, value: null };
  const live = await layer.head(bucket, key);
  if (!live.ok) return live;
  return strongMatch(ifMatch, etagOf(live.value)) ? { ok: true, value: live.value.generation }
    : { ok: false, error: { code: "precondition_failed" } };
}

/** Runs a write that reads `body`, and says why the body was refused when that is what stopped it. */
export async function consuming<T>(body: S3Body, write: () => Promise<Result<T>>): Promise<S3Result<T>> {
  let result: Result<T>;
  try {
    result = await write();
  } catch (e) {
    const refused = body.refusal();
    await body.stream.cancel().catch(() => undefined);
    if (refused) return { ok: false, error: refused };
    throw e;
  }
  if (result.ok) return result;
  await body.stream.cancel().catch(() => undefined);
  return { ok: false, error: body.refusal() ?? s3ErrorOf(result.error) };
}

export async function putObject(layer: ObjectLayer, request: Request, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const attributes = attributesOf(auth);
  if (!attributes.ok) return attributes.error;
  const body = await openBody(request, auth);
  if (!body.ok) return body.error;
  const condition = await writeCondition(layer, target, auth.header);
  if (!condition.ok) return s3ErrorOf(condition.error);
  const meta: PutMeta = { ...attributes.value, ifGenerationMatch: condition.value };
  const put = await consuming(body.value, () => layer.put(target.bucket, target.key, meta, body.value));
  if (!put.ok) return put.error;
  const checksum = body.value.checksum();
  return new Response(null, {
    headers: {
      ETag: quoted(etagOf(put.value)), "Cache-Control": "no-store",
      ...checksumHeaders(checksum), ...(checksum && { "x-amz-checksum-type": "FULL_OBJECT" }),
    },
  });
}

/** `x-amz-copy-source`, `bucket/key` with an optional leading slash, escaped once. */
export function copySourceOf(header: Header): S3Result<ObjectName> {
  const raw = (header("x-amz-copy-source") ?? "").replace(/^\//, "");
  if (raw.startsWith("arn:")) return { ok: false, error: unsupported("an access point as the copy source") };
  if (raw.includes("?")) return { ok: false, error: unsupported("a version of the copy source") };
  const path = uriDecode(raw);
  const slash = path?.indexOf("/") ?? -1;
  const key = path && slash > 0 ? parseObjectKey(path.slice(slash + 1)) : null;
  return path && key ? { ok: true, value: { bucket: path.slice(0, slash), key } }
    : refuse("InvalidArgument", "Copy Source must mention the source bucket and key: sourcebucket/sourcekey.");
}

export function copyAdmission(header: Header): Admission {
  const conditions = conditionsOf(header, "x-amz-copy-source-");
  return (source) => (evaluate(conditions, source) === "proceed" ? null : { code: "precondition_failed" });
}

export async function copyOnto(layer: ObjectLayer, auth: AuthenticatedRequest, target: Target): Promise<Response | S3Error> {
  const attributes = attributesOf(auth);
  if (!attributes.ok) return attributes.error;
  const source = copySourceOf(auth.header);
  if (!source.ok) return source.error;
  const directive = auth.header("x-amz-metadata-directive") ?? "COPY";
  if (directive !== "COPY" && directive !== "REPLACE") return s3Error("InvalidArgument", "Unknown metadata directive.");
  if (directive === "COPY" && source.value.bucket === target.bucket && source.value.key === target.key) {
    return s3Error("InvalidRequest", "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata.");
  }
  const condition = await writeCondition(layer, target, auth.header);
  if (!condition.ok) return s3ErrorOf(condition.error);
  const { access, ...metadata } = attributes.value;
  const copied = await copyObject(layer, {
    source: source.value, target, admits: copyAdmission(auth.header), replace: directive === "REPLACE" ? metadata : null, access,
    ifGenerationMatch: condition.value,
  });
  if (!copied.ok) return s3ErrorOf(copied.error);
  const { copy } = copied.value;
  return xmlResponse(copyDocument("CopyObjectResult", quoted(etagOf(copy)), copy.updated));
}

export const MAX_DELETES = 1000;
const CONCURRENT_DELETES = 6;

type Outcome = { key: string; error: S3Error | null };

function deleteRequestOf(bytes: Uint8Array): S3Result<{ keys: string[]; quiet: boolean }> {
  const root = parseXml(bytes, 2 * MAX_DELETES + 2);
  if (root?.name !== "Delete") return refuse("MalformedXML");
  const objects = root.children.filter((child) => child.name === "Object");
  const options = recordOf({ ...root, children: root.children.filter((child) => child.name !== "Object") }, ["Quiet"]);
  const quiet = options?.Quiet?.trim() ?? "false";
  if (!options || !["true", "false"].includes(quiet) || objects.length === 0 || objects.length > MAX_DELETES) return refuse("MalformedXML");
  const keys: string[] = [];
  for (const object of objects) {
    const record = recordOf(object, ["Key", "VersionId", "ETag", "LastModifiedTime", "Size"]);
    if (record?.Key === undefined) return refuse("MalformedXML");
    if (Object.keys(record).length > 1) return { ok: false, error: unsupported("a version or a condition on a deleted object") };
    keys.push(record.Key);
  }
  return { ok: true, value: { keys: [...new Set(keys)], quiet: quiet === "true" } };
}

/**
 * DeleteObjects. Each key costs several storage and database requests, and a
 * Worker invocation has only so many, so past `most` keys the rest answer a
 * retryable error of their own instead of failing the ones that were deleted.
 */
export async function deleteObjects(
  deps: ObjectLayerDeps, request: Request, auth: AuthenticatedRequest, bucket: string, most: number,
): Promise<Response | S3Error> {
  const authorized = await authorizeBucket(deps, auth.service, bucket, "delete_asset");
  if (!authorized.ok) {
    await request.body?.cancel().catch(() => undefined);
    return s3ErrorOf(authorized.error);
  }
  const body = await readBody(request, auth, MAX_XML_BYTES);
  if (!body.ok) return body.error;
  // The body can take long to arrive, and the key may have been revoked since.
  const service = await currentService(deps.compat, auth.service, Date.now());
  const layer = objectLayer(deps, service);
  const still = await authorizeBucket(deps, service, bucket, "delete_asset");
  if (!still.ok) return s3ErrorOf(still.error);
  const asked = deleteRequestOf(body.value);
  if (!asked.ok) return asked.error;
  const { keys, quiet } = asked.value;

  async function remove(raw: string): Promise<Outcome> {
    const key = parseObjectKey(raw);
    if (!key) return { key: raw, error: s3Error("InvalidArgument", "Invalid object key.") };
    try {
      const deleted = await layer.delete(bucket, key);
      return { key: raw, error: deleted.ok ? null : s3ErrorOf(deleted.error) };
    } catch (e) {
      console.error(e);
      return { key: raw, error: s3Error("InternalError") };
    }
  }

  const outcomes: Outcome[] = keys.slice(most).map((key) => ({ key, error: s3Error("SlowDown", `At most ${most} keys are deleted per request. Send this key again.`) }));
  const queue = keys.slice(0, most);
  await Promise.all(Array.from({ length: CONCURRENT_DELETES }, async () => {
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) outcomes.push(await remove(key));
  }));
  return xmlResponse(s3Document("DeleteResult", outcomes.map(({ key, error }) => {
    if (error) return `<Error>${element("Key", key)}${element("Code", error.code)}${element("Message", error.message)}</Error>`;
    return quiet ? "" : `<Deleted>${element("Key", key)}</Deleted>`;
  }).join("")));
}

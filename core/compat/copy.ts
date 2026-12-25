import type { ObjectLayer } from "./layer";
import type { CompatError, ObjectAccess, ObjectInfo, ObjectKey, PutMeta, Result, SizedBody } from "./model";
import { openBytes } from "./part";

export type ObjectName = { bucket: string; key: ObjectKey };

export type CopyMetadata = Pick<PutMeta, "contentType" | "contentEncoding" | "userMeta">;

/** The conditions a request puts on the source. */
export type Admission = (source: ObjectInfo) => CompatError | null;

export type CopyRequest = {
  source: ObjectName;
  target: ObjectName;
  admits: Admission;
  /** Null copies the source's metadata. */
  replace: CopyMetadata | null;
  access: ObjectAccess | null;
  ifGenerationMatch: number | null;
};

export type SourceRange = { first: number; last: number };

export type OpenSource = {
  info: ObjectInfo;
  body: SizedBody;
  /** Whether anyone may read the source. */
  public: boolean;
  /** False for a source that only the bucket's upstream has. */
  stored: boolean;
};

const fail = (error: CompatError): { ok: false; error: CompatError } => ({ ok: false, error });

/** Open the bytes to copy, as stored. The caller reads or cancels `body`. */
export async function openSource(
  layer: ObjectLayer, { bucket, key }: ObjectName, admits: Admission, range: SourceRange | null = null,
): Promise<Result<OpenSource>> {
  const opened = await layer.open(bucket, key);
  if (!opened.ok) return opened;
  const { info } = opened.value;
  const refused = admits(info);
  if (refused) return fail(refused);
  if (range && range.last >= info.size) {
    return fail({ code: "invalid", message: `The range ends past the source's ${info.size} bytes.` });
  }
  const grant = await layer.grant(bucket, key);
  if (!grant.ok) return grant;
  if (grant.value.info.generation !== info.generation) return fail({ code: "busy" });
  const part = range && { offset: range.first, length: range.last - range.first + 1 };
  const file = await openBytes(opened.value, part);
  if (!file) return fail({ code: "no_such_key" });
  if ("refused" in file) return fail(file.refused === 502 ? { code: "upstream_unavailable" } : { code: "not_implemented", what: "copying this object" });
  const size = part?.length ?? file.size;
  return { ok: true, value: { info, body: { stream: file.body as ReadableStream<Uint8Array>, size }, public: grant.value.public, stored: grant.value.stored } };
}

/**
 * Copy one object onto a key through the layer's own read and write, so both
 * ends are authorized, leased and hashed like any other request.
 *
 * The copy takes the bucket's default access, but a copy of an object that is
 * not public stays restricted unless the request names an ACL. A copy of a
 * stored object onto itself keeps its access. Any copy onto itself applies only
 * while the source is still the object it read.
 */
export async function copyObject(layer: ObjectLayer, request: CopyRequest): Promise<Result<{ source: ObjectInfo; copy: ObjectInfo }>> {
  const { target } = request;
  const opened = await openSource(layer, request.source, request.admits);
  if (!opened.ok) return opened;
  const { info, body, public: readable, stored } = opened.value;
  const onItself = info.bucket === target.bucket && info.key === target.key;
  const discard = async (error: CompatError) => {
    await body.stream.cancel().catch(() => undefined);
    return fail(error);
  };
  if (onItself && request.ifGenerationMatch !== null && request.ifGenerationMatch !== info.generation) {
    return discard({ code: "precondition_failed" });
  }
  const { contentType, contentEncoding, userMeta } = request.replace ?? info;
  const copied = await layer.put(target.bucket, target.key, {
    contentType, contentEncoding, userMeta,
    ifGenerationMatch: onItself ? info.generation : request.ifGenerationMatch,
    access: request.access ?? (readable || (onItself && stored) ? null : "restricted"),
  }, body).catch(async (e: unknown) => {
    await body.stream.cancel().catch(() => undefined);
    throw e;
  });
  if (copied.ok) return { ok: true, value: { source: info, copy: copied.value } };
  const raced = onItself && request.ifGenerationMatch === null && copied.error.code === "precondition_failed";
  return discard(raced ? { code: "busy" } : copied.error);
}

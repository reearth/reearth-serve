import type { Context, Hono } from "hono";
import { edited, type ObjectLayer } from "../layer";
import { parseObjectKey, type CompatError, type MetadataEdit, type ObjectInfo, type Result } from "../model";
import { isAclName, unreadAcl } from "./acl";
import type { GcsEnv } from "./auth";
import { readCapped } from "./multipart";
import { compatErrorResponse, gcsError, objectResource } from "./wire";

/** GCS allows 8 KiB of custom metadata; the rest of a full resource is small. */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 8 * 1024;

const UNSUPPORTED_PARAMS = ["ifGenerationNotMatch", "ifMetagenerationMatch", "ifMetagenerationNotMatch", "predefinedAcl", "overrideUnlockedRetention"];

/** What a client may set on a GCS object and Serve does not keep, by the value it stands at. */
const FIXED_FIELDS: Record<string, (info: ObjectInfo) => unknown> = {
  contentType: (info) => info.contentType,
  contentEncoding: (info) => info.contentEncoding,
  storageClass: () => "STANDARD",
  cacheControl: () => null, contentDisposition: () => null, contentLanguage: () => null, customTime: () => null,
  eventBasedHold: () => false, temporaryHold: () => false, retention: () => null, contexts: () => null, acl: () => null,
};

const ACL_ADVICE = "set the access of an object through its ACL";

const notImplemented = (what: string): { ok: false; error: CompatError } => ({ ok: false, error: { code: "not_implemented", what } });
const invalid = (message: string): { ok: false; error: CompatError } => ({ ok: false, error: { code: "invalid", message } });

type Method = "PATCH" | "PUT";

/** A field that is absent, null, empty or false asks for nothing where Serve holds nothing. */
const asksFor = (value: unknown) => (value === undefined || value === "" || value === false ? null : value);

/** What `resource` makes of the object's metadata. PATCH merges what is named; PUT replaces it all. */
export function metadataEditOf(method: Method, resource: Record<string, unknown>, info: ObjectInfo): Result<MetadataEdit> {
  const unread = Object.keys(resource).find((name) => name !== "acl" && isAclName(name));
  if (unread) return invalid(`${unread} is not read in the object's metadata; ${ACL_ADVICE}.`);
  for (const [field, current] of Object.entries(FIXED_FIELDS)) {
    if (resource[field] === undefined && (method === "PATCH" || field === "storageClass")) continue;
    if (asksFor(resource[field]) !== asksFor(current(info))) return notImplemented(`changing an object's ${field}`);
  }
  const { metadata } = resource;
  if (metadata === undefined && method === "PATCH") return { ok: true, value: { mode: "merge", values: {} } };
  if (metadata === undefined || metadata === null) return { ok: true, value: { mode: "replace", values: {} } };
  if (typeof metadata !== "object" || Array.isArray(metadata)) return invalid("metadata is not a JSON object.");
  const values: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(metadata)) {
    if (value !== null && typeof value !== "string") return invalid("A metadata value is not a string.");
    if (name === "" || /\p{Cc}/u.test(name) || (value !== null && /[\0\r\n]/.test(value))) return invalid("Metadata holds a name or a value that no header could.");
    values[name] = value;
  }
  const edit: MetadataEdit = method === "PATCH"
    ? { mode: "merge", values }
    : { mode: "replace", values: Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== null)) };
  const bytes = new TextEncoder().encode(Object.entries(edited(info.userMeta, edit)).flat().join("")).length;
  return bytes > MAX_METADATA_BYTES ? invalid("An object's metadata is at most 8 KiB.") : { ok: true, value: edit };
}

type Conditions = { generation: number | null; ifGenerationMatch: number | null };

function conditionsOf(c: Context<GcsEnv>): Result<Conditions> {
  const unread = unreadAcl(c, { query: "predefinedAcl" }, ACL_ADVICE);
  if (unread) return invalid(unread);
  const unsupported = UNSUPPORTED_PARAMS.find((name) => c.req.queries(name)?.some((value) => value !== ""));
  if (unsupported) return notImplemented(`${unsupported} on an object update`);
  const [generation, ifGenerationMatch] = ["generation", "ifGenerationMatch"].map((name) => c.req.query(name) || null);
  if ([generation, ifGenerationMatch].some((raw) => raw !== null && !/^\d{1,16}$/.test(raw))) return invalid("Invalid generation.");
  return { ok: true, value: { generation: generation === null ? null : Number(generation), ifGenerationMatch: ifGenerationMatch === null ? null : Number(ifGenerationMatch) } };
}

function violated({ generation, ifGenerationMatch }: Conditions, info: ObjectInfo): CompatError | null {
  if (generation !== null && generation !== info.generation) return { code: "no_such_key" };
  return ifGenerationMatch !== null && ifGenerationMatch !== info.generation ? { code: "precondition_failed" } : null;
}

async function resourceOf(c: Context<GcsEnv>): Promise<Result<Record<string, unknown>>> {
  const raw = await readCapped(c.req.raw.body, MAX_BODY_BYTES);
  if (!raw) return { ok: false, error: { code: "too_large" } };
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return { ok: true, value: value as Record<string, unknown> };
  } catch {
    // Answered below, as any other body that is no resource.
  }
  return invalid("The object resource is not a JSON object.");
}

/** objects.patch and objects.update, for custom metadata alone. */
export function metadataRoutes(app: Hono<GcsEnv>, layerOf: (c: Context<GcsEnv>) => ObjectLayer, apiOrigin: string): void {
  app.on(["PATCH", "PUT"], "/storage/v1/b/:bucket/o/:object", async (c) => {
    if (c.get("signedHeaders") !== undefined) return gcsError("json", "not_implemented", "Not implemented: a signed URL on an object update.");
    const bucket = c.req.param("bucket");
    const key = parseObjectKey(c.req.param("object"));
    if (!key) return gcsError("json", "invalid", "Invalid object name.");
    const result = await layerOf(c).editMetadata(bucket, key, async () => {
      const conditions = conditionsOf(c);
      if (!conditions.ok) return conditions;
      const resource = await resourceOf(c);
      if (!resource.ok) return resource;
      return {
        ok: true,
        value: {
          edit(info) {
            const error = violated(conditions.value, info);
            return error ? { ok: false, error } : metadataEditOf(c.req.method as Method, resource.value, info);
          },
        },
      };
    });
    return result.ok ? c.json(objectResource(result.value, apiOrigin)) : compatErrorResponse("json", result.error, `${bucket}/${key}`);
  });
}

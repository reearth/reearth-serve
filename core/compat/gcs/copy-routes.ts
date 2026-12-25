import type { Context, Hono } from "hono";
import { copyObject, type CopyMetadata, type ObjectName } from "../copy";
import { authorizeBucket, type ObjectLayer, type ObjectLayerDeps } from "../layer";
import { parseObjectKey, type CompatError, type ObjectInfo } from "../model";
import { attributesRefusal } from "../attributes";
import { predefinedAclOf, unreadAcl } from "./acl";
import type { GcsEnv } from "./auth";
import { readCapped } from "./multipart";
import { compatErrorResponse, gcsError, objectResource } from "./wire";

const COPY_BODY_MAX_BYTES = 64 * 1024;

/** Any other parameter that has a value is refused. The Go client sends some with none. */
const READ_PARAMS = [
  "alt", "prettyPrint", "projection", "destinationPredefinedAcl", "ifGenerationMatch", "ifSourceGenerationMatch", "sourceGeneration", "maxBytesRewrittenPerCall",
];

/** Fields of the destination resource a client may echo, which say nothing the copy could get wrong. */
const DESCRIPTIVE_FIELDS = ["bucket", "name", "kind", "id"];

type Settings = {
  metadata: CopyMetadata | null;
  access: "public" | "restricted" | null;
  ifGenerationMatch: number | null;
  ifSourceGenerationMatch: number | null;
  sourceGeneration: number | null;
};

const invalid = (message: string): CompatError => ({ code: "invalid", message });
const notImplemented = (what: string): CompatError => ({ code: "not_implemented", what });

function metadataOf(value: unknown): CopyMetadata | null | CompatError {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid("The object metadata is not a JSON object.");
  const { contentType, contentEncoding, metadata, ...rest } = value as Record<string, unknown>;
  for (const [name, field] of Object.entries(rest)) {
    if (DESCRIPTIVE_FIELDS.includes(name) || field === null || field === "") continue;
    if (name === "storageClass" && field === "STANDARD") continue;
    return notImplemented(`${name} on a copy`);
  }
  for (const text of [contentType, contentEncoding]) {
    if (text !== undefined && text !== null && typeof text !== "string") return invalid("Invalid object metadata.");
  }
  if (metadata !== undefined && metadata !== null
    && (typeof metadata !== "object" || Array.isArray(metadata) || Object.values(metadata).some((v) => typeof v !== "string"))) {
    return invalid("Invalid object metadata.");
  }
  if (!contentType && !contentEncoding && !metadata) return null;
  const replacement: CopyMetadata = {
    contentType: (contentType as string | undefined) || "application/octet-stream",
    contentEncoding: (contentEncoding as string | undefined) || null,
    userMeta: (metadata as Record<string, string> | undefined) ?? {},
  };
  const refused = attributesRefusal(replacement);
  return refused ? invalid(refused) : replacement;
}

function isError(value: object | null): value is CompatError {
  return value !== null && "code" in value;
}

async function settingsOf(c: Context<GcsEnv>): Promise<Settings | CompatError> {
  const unread = unreadAcl(c, { query: "destinationPredefinedAcl" }, "use the query parameter destinationPredefinedAcl");
  if (unread) return invalid(unread);
  const query = c.req.queries();
  for (const [name, values] of Object.entries(query)) {
    if (values.every((v) => v === "")) continue;
    if (!READ_PARAMS.includes(name)) return notImplemented(`${name} on a copy`);
    if (values.length > 1) return invalid(`${name} may be given once.`);
  }
  const generations: (number | null)[] = [];
  for (const name of ["ifGenerationMatch", "ifSourceGenerationMatch", "sourceGeneration"]) {
    const raw = query[name]?.[0] || null;
    if (raw !== null && !/^\d{1,16}$/.test(raw)) return invalid(`Invalid ${name}.`);
    generations.push(raw === null ? null : Number(raw));
  }
  const acl = predefinedAclOf(query.destinationPredefinedAcl?.[0] || null);
  if (!acl.ok) return invalid(acl.message);
  const raw = await readCapped(c.req.raw.body, COPY_BODY_MAX_BYTES);
  if (!raw) return { code: "too_large" };
  let metadata: ReturnType<typeof metadataOf> = null;
  if (raw.length > 0) {
    try {
      metadata = metadataOf(JSON.parse(new TextDecoder().decode(raw)));
    } catch {
      return invalid("The object metadata is not JSON.");
    }
    if (isError(metadata)) return metadata;
  }
  const [ifGenerationMatch, ifSourceGenerationMatch, sourceGeneration] = generations;
  return { metadata, access: acl.access, ifGenerationMatch, ifSourceGenerationMatch, sourceGeneration };
}

/** `objects.copy` and `objects.rewrite`, which here always finishes in one call (ADR-019 section 3). */
export function copyRoutes(app: Hono<GcsEnv>, deps: ObjectLayerDeps, layerOf: (c: Context<GcsEnv>) => ObjectLayer, apiOrigin: string): void {
  const paths = (verb: string) => `/storage/v1/b/:bucket/o/:object/${verb}/b/:toBucket/o/:toObject` as const;

  async function copy(c: Context<GcsEnv>, answer: (copy: ObjectInfo) => object): Promise<Response> {
    if (c.get("signedHeaders") !== undefined) return gcsError("json", "not_implemented", "Not implemented: a signed URL on a copy.");
    const [from, to] = [c.req.param("object"), c.req.param("toObject")].map((name) => parseObjectKey(name ?? ""));
    if (!from || !to) return gcsError("json", "invalid", "Invalid object name.");
    const allowed = await authorizeBucket(deps, c.get("service"), c.req.param("toBucket")!, "create_asset");
    if (!allowed.ok) return compatErrorResponse("json", allowed.error);
    const settings = await settingsOf(c);
    if ("code" in settings) return compatErrorResponse("json", settings);
    const source: ObjectName = { bucket: c.req.param("bucket")!, key: from };
    const { sourceGeneration, ifSourceGenerationMatch } = settings;
    const copied = await copyObject(layerOf(c), {
      source,
      target: { bucket: c.req.param("toBucket")!, key: to },
      admits(info) {
        if (sourceGeneration !== null && sourceGeneration !== info.generation) return { code: "no_such_key" };
        return ifSourceGenerationMatch !== null && ifSourceGenerationMatch !== info.generation ? { code: "precondition_failed" } : null;
      },
      replace: settings.metadata,
      access: settings.access,
      ifGenerationMatch: settings.ifGenerationMatch,
    });
    if (!copied.ok) return compatErrorResponse("json", copied.error, `${source.bucket}/${source.key}`);
    return c.json(answer(copied.value.copy));
  }

  app.post(paths("copyTo"), (c) => copy(c, (info) => objectResource(info, apiOrigin)));

  app.post(paths("rewriteTo"), (c) => copy(c, (info) => ({
    kind: "storage#rewriteResponse",
    totalBytesRewritten: String(info.size),
    objectSize: String(info.size),
    done: true,
    resource: objectResource(info, apiOrigin),
  })));
}

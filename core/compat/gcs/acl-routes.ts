import type { Context, Hono } from "hono";
import type { GrantRequest } from "../acl";
import type { ObjectGrant, ObjectLayer } from "../layer";
import { parseObjectKey, type CompatError, type ObjectInfo, type ObjectKey } from "../model";
import type { GcsEnv } from "./auth";
import { readCapped } from "./multipart";
import { compatErrorResponse, gcsError } from "./wire";

const ALL_USERS = "allUsers";

const ACL_BODY_MAX_BYTES = 64 * 1024;

const GENERATION_PARAMS = ["generation", "ifGenerationMatch", "ifGenerationNotMatch", "ifMetagenerationMatch", "ifMetagenerationNotMatch"];

const GCS_ROLES = ["OWNER", "READER", "WRITER"];

type BodyRule = { entityFrom: "body" | "path"; role: "required" | "optional" };

const BODY_RULES = {
  insert: { entityFrom: "body", role: "required" },
  update: { entityFrom: "path", role: "required" },
  patch: { entityFrom: "path", role: "optional" },
} satisfies Record<string, BodyRule>;

const notImplemented = (what: string): CompatError => ({ code: "not_implemented", what });
const invalid = (message: string): CompatError => ({ code: "invalid", message });

function aclBodyError(value: unknown, bucket: string, rule: BodyRule): CompatError | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid("The ACL entry is not a JSON object.");
  const { entity, role, bucket: named } = value as Record<string, unknown>;
  if (named !== undefined && named !== bucket) return invalid("The ACL entry names another bucket.");
  if (rule.entityFrom === "body") {
    if (typeof entity !== "string") return invalid("Required entity.");
    if (entity !== ALL_USERS) return notImplemented("ACL entities other than allUsers");
  } else if (entity !== undefined && entity !== ALL_USERS) {
    return invalid("The ACL entry names another entity than the path.");
  }
  if (role === undefined) return rule.role === "required" ? invalid("Required role.") : null;
  if (typeof role !== "string" || !GCS_ROLES.includes(role)) return invalid("Invalid role.");
  return role === "READER" ? null : notImplemented(`allUsers role ${role}`);
}

function aclEntry(info: ObjectInfo, apiOrigin: string) {
  const name = encodeURIComponent(info.key);
  return {
    kind: "storage#objectAccessControl",
    id: `${info.bucket}/${info.key}/${info.generation}/${ALL_USERS}`,
    selfLink: `${apiOrigin}/storage/v1/b/${info.bucket}/o/${name}/acl/${ALL_USERS}`,
    bucket: info.bucket,
    object: info.key,
    generation: String(info.generation),
    entity: ALL_USERS,
    role: "READER",
    etag: info.etag,
  };
}

function aclList(grant: ObjectGrant, apiOrigin: string) {
  return { kind: "storage#objectAccessControls", items: grant.public ? [aclEntry(grant.info, apiOrigin)] : [] };
}

type Target = { bucket: string; key: ObjectKey };

function targetOf(c: Context<GcsEnv>): Target | Response {
  const key = parseObjectKey(c.req.param("object") ?? "");
  if (!key) return gcsError("json", "invalid", "Invalid object name.");
  return { bucket: c.req.param("bucket")!, key };
}

function pathRefusal(c: Context<GcsEnv>): CompatError | null {
  const entity = c.req.param("entity");
  if (entity !== undefined && entity !== ALL_USERS) return notImplemented("ACL entities other than allUsers");
  const unsupported = GENERATION_PARAMS.find((name) => c.req.queries(name) !== undefined);
  return unsupported ? notImplemented(`${unsupported} on an object ACL`) : null;
}

async function bodyRefusal(c: Context<GcsEnv>, bucket: string, rule: BodyRule): Promise<CompatError | null> {
  const raw = await readCapped(c.req.raw.body, ACL_BODY_MAX_BYTES);
  if (!raw) return { code: "too_large" };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return invalid("The ACL entry is not JSON.");
  }
  return aclBodyError(value, bucket, rule);
}

export function aclRoutes(app: Hono<GcsEnv>, layerOf: (c: Context<GcsEnv>) => ObjectLayer, apiOrigin: string): void {
  const OBJECT_ACL = "/storage/v1/b/:bucket/o/:object/acl";
  const ENTITY_ACL = `${OBJECT_ACL}/:entity`;

  async function change(c: Context<GcsEnv>, request: GrantRequest, rule: BodyRule | null): Promise<Response | ObjectGrant> {
    const target = targetOf(c);
    if (target instanceof Response) return target;
    const result = await layerOf(c).changeGrant(target.bucket, target.key, async () => {
      const refused = pathRefusal(c) ?? (rule && await bodyRefusal(c, target.bucket, rule));
      return refused ? { ok: false, error: refused } : { ok: true, value: request };
    });
    return result.ok ? result.value : compatErrorResponse("json", result.error, `${target.bucket}/${target.key}`);
  }

  async function entry(c: Context<GcsEnv>, request: GrantRequest, rule: BodyRule): Promise<Response> {
    const result = await change(c, request, rule);
    return result instanceof Response ? result : c.json(aclEntry(result.info, apiOrigin));
  }

  async function read(c: Context<GcsEnv>, answer: (grant: ObjectGrant) => Response): Promise<Response> {
    const target = targetOf(c);
    if (target instanceof Response) return target;
    const result = await layerOf(c).grant(target.bucket, target.key);
    if (!result.ok) return compatErrorResponse("json", result.error, `${target.bucket}/${target.key}`);
    const refused = pathRefusal(c);
    return refused ? compatErrorResponse("json", refused) : answer(result.value);
  }

  for (const path of [OBJECT_ACL, ENTITY_ACL]) {
    app.use(path, async (c, next) => c.get("signedHeaders") === undefined ? next() : gcsError("json", "not_implemented", "Not implemented: a signed URL on an object ACL."));
  }

  app.get(OBJECT_ACL, (c) => read(c, (grant) => c.json(aclList(grant, apiOrigin))));

  app.post(OBJECT_ACL, (c) => entry(c, "grant", BODY_RULES.insert));

  app.get(ENTITY_ACL, (c) => read(c, (grant) =>
    grant.public ? c.json(aclEntry(grant.info, apiOrigin)) : compatErrorResponse("json", { code: "no_such_grant" })));

  app.put(ENTITY_ACL, (c) => entry(c, "grant", BODY_RULES.update));

  app.patch(ENTITY_ACL, (c) => entry(c, "updateExisting", BODY_RULES.patch));

  app.delete(ENTITY_ACL, async (c) => {
    const result = await change(c, "revoke", null);
    return result instanceof Response ? result : c.body(null, 204);
  });
}

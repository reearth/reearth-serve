import type { Context, Hono } from "hono";
import type { GrantRequest } from "../acl";
import type { ObjectGrant, ObjectLayer } from "../layer";
import { parseObjectKey, type CompatError, type ObjectInfo, type ObjectKey } from "../model";
import type { GcsEnv } from "./auth";
import { readCapped } from "./multipart";
import { compatErrorResponse, gcsError } from "./wire";

const ALL_USERS = "allUsers";

const ACL_BODY_MAX_BYTES = 64 * 1024;

/** A conditional or historical ACL call would need per-generation ACLs, which Serve does not keep. */
const UNSUPPORTED_QUERY = ["generation", "ifGenerationMatch", "ifGenerationNotMatch", "ifMetagenerationMatch", "ifMetagenerationNotMatch"];

const GCS_ROLES = ["OWNER", "READER", "WRITER"];

type BodyRule = { entity: "required" | "optional"; role: "required" | "optional" };

const BODY_RULES = {
  insert: { entity: "required", role: "required" },
  update: { entity: "optional", role: "required" },
  patch: { entity: "optional", role: "optional" },
} satisfies Record<string, BodyRule>;

const notImplemented = (what: string): CompatError => ({ code: "not_implemented", what });
const invalid = (message: string): CompatError => ({ code: "invalid", message });

/**
 * Accept exactly a body that asks for allUsers READER. Every other entity and
 * role answers 501 rather than being stored or dropped, so a request can never
 * name a grant Serve does not enforce.
 */
export function aclBodyError(value: unknown, bucket: string, rule: BodyRule): CompatError | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid("The ACL entry is not a JSON object.");
  const { entity, role, bucket: named } = value as Record<string, unknown>;
  if (named !== undefined && named !== bucket) return invalid("The ACL entry names another bucket.");
  if (entity === undefined && rule.entity === "required") return invalid("Required entity.");
  if (entity !== undefined) {
    if (typeof entity !== "string") return invalid("Invalid entity.");
    if (rule.entity === "required" && entity !== ALL_USERS) return notImplemented("ACL entities other than allUsers");
    if (entity !== ALL_USERS) return invalid("The ACL entry names another entity than the path.");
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
  const unsupported = UNSUPPORTED_QUERY.find((name) => (c.req.query(name) ?? "") !== "");
  if (unsupported) return compatErrorResponse("json", notImplemented(`${unsupported} on an object ACL`));
  const key = parseObjectKey(c.req.param("object") ?? "");
  if (!key) return gcsError("json", "invalid", "Invalid object name.");
  return { bucket: c.req.param("bucket")!, key };
}

function entityTarget(c: Context<GcsEnv>): Target | Response {
  if (c.req.param("entity") !== ALL_USERS) return compatErrorResponse("json", notImplemented("ACL entities other than allUsers"));
  return targetOf(c);
}

async function bodyError(c: Context<GcsEnv>, bucket: string, rule: BodyRule): Promise<Response | null> {
  const raw = await readCapped(c.req.raw.body, ACL_BODY_MAX_BYTES);
  if (!raw) return gcsError("json", "too_large");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return gcsError("json", "invalid", "The ACL entry is not JSON.");
  }
  const error = aclBodyError(value, bucket, rule);
  return error && compatErrorResponse("json", error);
}

/**
 * objectAccessControls for the `allUsers` entity (ADR-019 §3, Visibility):
 * a grant makes the asset `public`, a revoke makes it `restricted`.
 */
export function aclRoutes(app: Hono<GcsEnv>, layerOf: (c: Context<GcsEnv>) => ObjectLayer, apiOrigin: string): void {
  const OBJECT_ACL = "/storage/v1/b/:bucket/o/:object/acl";
  const ENTITY_ACL = `${OBJECT_ACL}/:entity`;

  async function change(c: Context<GcsEnv>, target: Target | Response, request: GrantRequest, rule: BodyRule): Promise<Response> {
    if (target instanceof Response) return target;
    const refused = await bodyError(c, target.bucket, rule);
    if (refused) return refused;
    const result = await layerOf(c).changeGrant(target.bucket, target.key, request);
    if (!result.ok) return compatErrorResponse("json", result.error, `${target.bucket}/${target.key}`);
    return c.json(aclEntry(result.value.info, apiOrigin));
  }

  app.get(OBJECT_ACL, async (c) => {
    const target = targetOf(c);
    if (target instanceof Response) return target;
    const result = await layerOf(c).grant(target.bucket, target.key);
    if (!result.ok) return compatErrorResponse("json", result.error, `${target.bucket}/${target.key}`);
    return c.json(aclList(result.value, apiOrigin));
  });

  app.post(OBJECT_ACL, (c) => change(c, targetOf(c), "grant", BODY_RULES.insert));

  app.get(ENTITY_ACL, async (c) => {
    const target = entityTarget(c);
    if (target instanceof Response) return target;
    const result = await layerOf(c).grant(target.bucket, target.key);
    if (!result.ok) return compatErrorResponse("json", result.error, `${target.bucket}/${target.key}`);
    if (!result.value.public) return compatErrorResponse("json", { code: "no_such_grant" });
    return c.json(aclEntry(result.value.info, apiOrigin));
  });

  app.put(ENTITY_ACL, (c) => change(c, entityTarget(c), "grant", BODY_RULES.update));

  app.patch(ENTITY_ACL, (c) => change(c, entityTarget(c), "touch", BODY_RULES.patch));

  app.delete(ENTITY_ACL, async (c) => {
    const target = entityTarget(c);
    if (target instanceof Response) return target;
    const result = await layerOf(c).changeGrant(target.bucket, target.key, "revoke");
    if (!result.ok) return compatErrorResponse("json", result.error, `${target.bucket}/${target.key}`);
    return c.body(null, 204);
  });
}

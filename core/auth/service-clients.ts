import { z } from "zod";
import { SERVICE_ROLES, type ServiceClient, type ServiceClients } from "./types";

const SETTING = "SERVICE_CLIENTS";

const SERVICE_ID_PREFIX = "service:";

/** `holderOf` refuses a person's `sub` of this form. */
export function serviceUserId(clientId: string): string {
  return `${SERVICE_ID_PREFIX}${clientId}`;
}

const identifier = z.string().regex(/^[\x21-\x7e]+$/, "must be printable ASCII without spaces");
const clientSchema = z.strictObject({
  sub: identifier,
  workspaces: z.array(identifier).min(1),
  role: z.enum(SERVICE_ROLES),
});

export function parseServiceClients(env: { SERVICE_CLIENTS?: string; OIDC_ISSUER_URL?: string; OIDC_AUDIENCE?: string }): ServiceClients {
  const raw: unknown = env.SERVICE_CLIENTS;
  if (raw === undefined || raw === "") return new Map();
  if (typeof raw !== "string") throw new Error(`${SETTING} must be a string`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${SETTING}: not valid JSON`);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(`${SETTING}: expected an object from client id to {"sub", "workspaces", "role"}`);
  const clients = new Map(Object.entries(json).map(([id, value]) => [id, parseClient(id, value)]));
  for (const needed of ["OIDC_ISSUER_URL", "OIDC_AUDIENCE"] as const) {
    if (clients.size > 0 && !env[needed]?.trim()) throw new Error(`${SETTING} needs ${needed}`);
  }
  return clients;
}

function parseClient(id: string, value: unknown): ServiceClient {
  if (!identifier.safeParse(id).success) throw new Error(`${SETTING}: a client id must be printable ASCII without spaces`);
  const parsed = clientSchema.safeParse(value);
  if (parsed.success) return { id, ...parsed.data };
  const [issue] = parsed.error.issues;
  throw new Error(`${SETTING}: client ${id}: ${[...issue.path, issue.message].join(": ")}`);
}

type TokenHolder = { kind: "user" } | { kind: "service"; client: ServiceClient } | { kind: "refused" };

/**
 * `azp` is the client a token was issued to (OpenID Connect Core, section 2),
 * and `client_id` (RFC 9068) stands in for it. A listed client's token with
 * another subject is refused: it can be a person's, signed in through that
 * client, and neither the program's rights nor the person's fit it.
 */
export function holderOf(token: { sub: string; azp?: unknown; client_id?: unknown }, clients: ServiceClients): TokenHolder {
  if (clients.size === 0) return { kind: "user" };
  const clientId = token.azp === undefined ? token.client_id : token.azp;
  if (clientId !== undefined && typeof clientId !== "string") return { kind: "refused" };
  const client = clientId === undefined ? undefined : clients.get(clientId);
  if (client) return token.sub === client.sub ? { kind: "service", client } : { kind: "refused" };
  return token.sub.startsWith(SERVICE_ID_PREFIX) ? { kind: "refused" } : { kind: "user" };
}

if (import.meta.vitest) {
  const { test, expect, describe } = import.meta.vitest;
  const oidc = { OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve" };
  const client = { sub: "svc-a@clients", workspaces: ["ws1"], role: "editor" };
  const parse = (value: unknown) => parseServiceClients({ ...oidc, SERVICE_CLIENTS: JSON.stringify(value) });

  describe("parseServiceClients", () => {
    test("clients are read by id, with their subject, workspaces and role", () => {
      const clients = parse({ "svc-a": client, "svc-b": { ...client, workspaces: ["ws1", "ws2"], role: "viewer" } });
      expect(clients.get("svc-a")).toEqual({ id: "svc-a", ...client });
      expect(clients.get("svc-b")).toEqual({ id: "svc-b", sub: "svc-a@clients", workspaces: ["ws1", "ws2"], role: "viewer" });
    });

    test("no client is known when the setting is unset, blank or lists none, and it then needs no issuer", () => {
      expect(parseServiceClients({}).size).toBe(0);
      expect(parseServiceClients({ SERVICE_CLIENTS: "" }).size).toBe(0);
      expect(parseServiceClients({ SERVICE_CLIENTS: "{}" }).size).toBe(0);
    });

    test("a name every object has is a client only when it is listed", () => {
      for (const name of ["constructor", "toString", "__proto__"]) {
        expect(parse({ "svc-a": client }).get(name)).toBeUndefined();
        const listed = (value: unknown) => parseServiceClients({ ...oidc, SERVICE_CLIENTS: `{"${name}":${JSON.stringify(value)}}` });
        expect(listed(client).get(name)).toEqual({ id: name, ...client });
        expect(() => listed({})).toThrow(`SERVICE_CLIENTS: client ${name}: `);
      }
    });

    test.each([0, false, ["{}"], { "svc-a": client }])("a setting that is not text is an error: %j", (value) => {
      expect(() => parseServiceClients({ ...oidc, SERVICE_CLIENTS: value as unknown as string })).toThrow("SERVICE_CLIENTS must be a string");
    });

    test.each([
      ["another role", { ...client, role: "admin" }, "role"],
      ["the owner role", { ...client, role: "owner" }, "role"],
      ["no role", { ...client, role: undefined }, "role"],
      ["no workspace", { ...client, workspaces: [] }, "workspaces"],
      ["one workspace that is not in a list", { ...client, workspaces: "ws1" }, "workspaces"],
      ["a blank workspace", { ...client, workspaces: ["ws1", " "] }, "workspaces"],
      ["no subject", { ...client, sub: undefined }, "sub"],
      ["a blank subject", { ...client, sub: "" }, "sub"],
      ["an invisible character in its subject", { ...client, sub: "svc-a\u200b" }, "sub"],
      ["a field it does not know", { ...client, projects: ["p1"] }, "projects"],
      ["no fields", null, "object"],
    ])("a client with %s is an error that names the client and the field", (_, value, field) => {
      expect(() => parse({ "svc-a": client, "svc-bad": value })).toThrow(new RegExp(`^SERVICE_CLIENTS: client svc-bad: .*${field}`));
    });

    test.each([
      ["not JSON", "{svc"],
      ["a list", JSON.stringify([client])],
      ["null", "null"],
      ["a blank client id", JSON.stringify({ " ": client })],
      ["a client id with an invisible character", JSON.stringify({ "svc-a\u200b": client })],
    ])("%s is an error that names the setting", (_, raw) => {
      expect(() => parseServiceClients({ ...oidc, SERVICE_CLIENTS: raw })).toThrow(/^SERVICE_CLIENTS: /);
    });

    test.each(["OIDC_ISSUER_URL", "OIDC_AUDIENCE"] as const)("a client needs %s", (setting) => {
      for (const value of [undefined, " "]) {
        expect(() => parseServiceClients({ ...oidc, [setting]: value, SERVICE_CLIENTS: JSON.stringify({ "svc-a": client }) }))
          .toThrow(`SERVICE_CLIENTS needs ${setting}`);
      }
    });
  });
}

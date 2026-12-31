import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { uniqueSymbol, type HandlerUniqueProperty } from "hono-openapi";
import { findTargetHandler } from "hono/utils/handler";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import * as access from "./auth/access";
import { MAX_BODY_BYTES } from "./body-limit";
import { encodeEventCursor } from "./event/cursor";
import { checkApiErrors, expectRegisteredProblem, expectProblem as expectHttpProblem, withDetail } from "./errors.testing";
import { admitOnly, AdmittedAuthorizer } from "./tenancy/admitted";
import { routeContracts } from "./openapi.testing";
import { createApp, siteApp } from "./app";
import { gcsApp } from "./compat/gcs/app";
import { s3App } from "./compat/s3/app";
import type { AppEnv, Deps } from "./types";
import type { PresignedUrlGenerator } from "./asset/repository";
import { storageKey } from "./asset/usecase/shared";
import { buildNodeRuntime } from "../runtime/node/deps";
import { MemoryDnsResolver } from "../adapters/memory/dns";
import { writeZip } from "../adapters/memory/zip";
import { SIGNING_SECRET } from "../adapters/memory/fixture";

// hono keeps app.use and route handlers in one list; only the use() calls tell them apart.
const useHandlers = vi.hoisted(() => new WeakSet<object>());
const terminalHandlers = vi.hoisted(() => new WeakSet<object>());
vi.mock("hono", async (importOriginal) => {
  const hono = await importOriginal<typeof import("hono")>();
  const { METHODS } = await import("hono/router");
  class RecordingHono extends hono.Hono {
    constructor(...args: ConstructorParameters<typeof hono.Hono>) {
      super(...args);
      for (const method of [...METHODS, "on", "all"] as const) {
        const register = this[method];
        Object.assign(this, { [method]: (...args: unknown[]) => {
          const last = args.at(-1);
          if (typeof last === "function") terminalHandlers.add(last);
          return Reflect.apply(register, this, args);
        } });
      }
      const use = this.use;
      this.use = ((...handlers: unknown[]) => {
        for (const h of handlers) if (typeof h === "function") useHandlers.add(h);
        return use(...(handlers as Parameters<typeof use>));
      }) as typeof use;
    }
  }
  return { ...hono, Hono: RecordingHono };
});

type Caller = "anonymous" | "other tenant" | "token for another asset";
type Expectation = "refused" | "scoped";
type ClassRule = { callers: Partial<Record<Caller, Expectation>> & { "other tenant": Expectation }; viewer: boolean } | null;

const CLASSES = {
  public: null,
  "internal-secret": null,
  "erasure-secret": null,
  session: { callers: { anonymous: "scoped", "other tenant": "scoped" }, viewer: false },
  "signed-in": { callers: { anonymous: "refused", "other tenant": "scoped" }, viewer: false },
  "asset-role": { callers: { anonymous: "refused", "other tenant": "refused" }, viewer: true },
  "project-role": { callers: { anonymous: "refused", "other tenant": "refused" }, viewer: true },
  "workspace-role": { callers: { anonymous: "refused", "other tenant": "refused" }, viewer: true },
  delivery: {
    callers: { anonymous: "refused", "other tenant": "refused", "token for another asset": "refused" },
    viewer: true,
  },
  "compat-credential": { callers: { anonymous: "refused", "other tenant": "refused" }, viewer: false },
  // A bearer token is a malformed S3 request, so it answers 400.
  "compat-access-key": { callers: { anonymous: "refused", "other tenant": "scoped" }, viewer: false },
} as const satisfies Record<string, ClassRule>;
type RouteClass = keyof typeof CLASSES;
const isRouteClass = (value: string): value is RouteClass => Object.hasOwn(CLASSES, value);

type Surface = "api" | "site" | "gcs" | "s3";
type Policy = Record<Surface, Record<string, RouteClass>>;

const SNAPSHOT = new URL("./route-policy.snapshot.json", import.meta.url);
const UNCLASSIFIED = "unclassified";

const ISSUER = "https://issuer.example.test/";
const TOKEN_SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const BASE_URL = "https://serve.example.test";
const SITE_SUFFIX = ".sites.example.net";
const GCS_HOST = "gcs.example.test";
const S3_HOST = "s3.example.test";
const NOTICE = {
  url: "https://app.example.test/", audience: "app", projectId: "p", bucket: "media", messageType: "t", metadataKey: "k", idField: "id",
};
const NOTICE_KEYS = { keys: [{ ...generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }), kid: "k1" }] };
const INTERNAL_SECRET = "internal-api-secret";

const presignedUrls: PresignedUrlGenerator = {
  generatePutUrl: async (key) => ({ url: `https://uploads.example.test/${key}`, headers: {} }),
  createMultipartUpload: async () => "multipart-upload",
  generateUploadPartUrl: async (key, _uploadId, part) => `https://uploads.example.test/${key}?part=${part}`,
  completeMultipartUpload: async () => {},
  abortMultipartUpload: async () => {},
};

function runtimeDeps(): Deps {
  const { deps } = buildNodeRuntime({
    BASE_URL,
    SIGNING_SECRET,
    COMPAT_GCS_HOST: GCS_HOST,
    COMPAT_S3_HOST: S3_HOST,
    COMPAT_SECRET_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } }),
    COMPAT_ARCHIVE_NOTICE: JSON.stringify(NOTICE),
    COMPAT_NOTICE_KEY: JSON.stringify(NOTICE_KEYS),
    INTERNAL_API_SECRET: INTERNAL_SECRET,
    WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } }),
    DELIVERY_TOKEN_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }),
  });
  return {
    ...deps,
    // No DNS lookup and no delivery: the probes are about who may call.
    webhooks: deps.webhooks && {
      ...deps.webhooks,
      transport: { checkAddress: async () => null, send: async () => ({ status: 204, retryAfter: null }) },
      wake: { send: async () => {} },
    },
    auth: { issuer: ISSUER, jwks: (async () => TOKEN_SECRET) as unknown as JWTVerifyGetKey },
    dns: new MemoryDnsResolver(),
    siteHostSuffix: SITE_SUFFIX,
    presignedUrls,
  };
}

function routesOf(app: Hono<never>): string[] {
  const keys = app.routes
    .filter((r) => !useHandlers.has(findTargetHandler(r.handler)))
    .map((r) => `${r.method} ${r.path}`);
  return [...new Set(keys)].sort();
}

function registeredRoutes(): Record<Surface, string[]> {
  const deps = runtimeDeps();
  return {
    api: routesOf(createApp(deps) as unknown as Hono<never>),
    site: routesOf(siteApp(deps) as unknown as Hono<never>),
    gcs: routesOf(gcsApp(deps, `https://${GCS_HOST}`) as unknown as Hono<never>),
    s3: routesOf(s3App(deps, deps.compatS3!, BASE_URL) as unknown as Hono<never>),
  };
}

function readPolicy(): Policy {
  return JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Policy;
}

if (process.env.UPDATE_ROUTE_POLICY === "1") {
  const current = readPolicy();
  const next = Object.fromEntries(Object.entries(registeredRoutes()).map(([surface, routes]) => [
    surface,
    Object.fromEntries(routes.map((r) => [r, current[surface as Surface]?.[r] ?? UNCLASSIFIED])),
  ]));
  writeFileSync(SNAPSHOT, `${JSON.stringify(next, null, 2)}\n`);
}

const policy = readPolicy();

describe("route policy snapshot", () => {
  const registered = registeredRoutes();
  test("each API operation has one terminal handler for a specific method", () => {
    const terminals = [];
    for (const { path, method, handler } of createApp(runtimeDeps()).routes) {
      if (!path.startsWith("/api/v1/") || !terminalHandlers.has(findTargetHandler(handler))) continue;
      expect(method, path).not.toBe("ALL");
      terminals.push(`${method} ${path}`);
    }
    expect(terminals.sort()).toEqual(registered.api.filter((key) => key.includes(" /api/v1/")));
  });

  for (const surface of Object.keys(registered) as Surface[]) {
    test(`${surface}: every registered route has a class, and every class a route`, () => {
      const declared = Object.keys(policy[surface] ?? {}).sort();
      expect(registered[surface], "routes changed; rerun with UPDATE_ROUTE_POLICY=1 and classify the new ones")
        .toEqual(declared);
      const unclassified = declared.filter((r) => !isRouteClass(policy[surface][r]));
      expect(unclassified, "set a class from CLASSES for each").toEqual([]);
    });
  }
});

type Headers = Record<string, string>;

async function bearer(sub: string): Promise<Headers> {
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(ISSUER).setSubject(sub)
    .setExpirationTime("1h")
    .sign(TOKEN_SECRET);
  return { Authorization: `Bearer ${jwt}` };
}

type Call = { method: string; path: string; headers?: Headers; body?: unknown; host?: string };
type Response = { status: number; headers: Headers; text: string };

async function send(app: Hono<never>, call: Call): Promise<Response> {
  const json = call.body !== undefined && typeof call.body !== "string";
  const res = await app.request(`https://${call.host ?? "serve.example.test"}${call.path}`, {
    method: call.method,
    headers: { ...(json && { "Content-Type": "application/json" }), ...(call.host && { Host: call.host }), ...call.headers },
    body: call.body === undefined ? undefined : json ? JSON.stringify(call.body) : call.body as string,
  });
  const text = await res.text();
  if (res.status >= 400 && call.path.startsWith("/api/v1/")) expectRegisteredProblem(res, JSON.parse(text), call.path);
  return { status: res.status, headers: Object.fromEntries(res.headers), text };
}

function appsFor(deps: Deps): Record<Surface, Hono<never>> {
  const api = createApp(deps) as unknown as Hono<never>;
  return { api, site: siteApp(deps) as unknown as Hono<never>, gcs: api, s3: api };
}

async function world(anonymousUploadEnabled = false) {
  const deps = { ...runtimeDeps(), anonymousUploadEnabled };
  const apps = appsFor(deps);
  const owner = await bearer("owner");
  const other = await bearer("other-tenant");
  const viewer = await bearer("viewer");
  const as = async (headers: Headers, call: Call, expected: number) => {
    const res = await send(apps.api, { ...call, headers: { ...headers, ...call.headers } });
    if (res.status !== expected) throw new Error(`seed ${call.method} ${call.path}: ${res.status} ${res.text}`);
    return JSON.parse(res.text);
  };
  const upload = (filename: string, contentType: string, body: string, extra: Headers = {}) => ({
    "X-Filename": filename, "Content-Length": String(body.length), "Content-Type": contentType, ...extra,
  });

  const workspace = (await as(owner, { method: "POST", path: "/api/v1/workspaces", body: { name: "W" } }, 201)).workspace.id as string;
  await as(other, { method: "POST", path: "/api/v1/workspaces", body: { name: "Other" } }, 201);
  const project = (await as(owner, { method: "POST", path: "/api/v1/projects", body: { name: "P", workspaceId: workspace } }, 201)).project.id as string;
  const emptyZip = new TextDecoder().decode(writeZip([]));
  const archive = (await as(owner, {
    method: "POST", path: "/api/v1/assets", body: emptyZip,
    headers: upload("site.zip", "application/zip", emptyZip, { "X-Project-Id": project, "X-Skip-Extraction": "true" }),
  }, 201)).asset.id as string;
  const file = (await as(owner, {
    method: "POST", path: "/api/v1/assets", body: "hello",
    headers: upload("data.txt", "text/plain", "hello", { "X-Project-Id": project }),
  }, 201)).asset.id as string;
  await as(owner, { method: "PATCH", path: `/api/v1/assets/${file}`, body: { access: "restricted" } }, 200);
  await as(owner, {
    method: "POST", path: `/api/v1/assets/${file}`, body: "world",
    headers: upload("data.txt", "text/plain", "world"),
  }, 201);
  const versions = (await as(owner, { method: "GET", path: `/api/v1/assets/${file}/versions` }, 200)).versions as { id: string }[];
  const version = versions[0].id;
  const job = (await as(owner, { method: "POST", path: `/api/v1/assets/${archive}/extract` }, 201)).job.id as string;
  const host = (await as(owner, { method: "POST", path: `/api/v1/assets/${archive}/hosts`, body: { hostname: "flood-map" } }, 201)).host.hostname as string;
  const bucket = (await as(owner, { method: "POST", path: `/api/v1/projects/${project}/compat/buckets`, body: { name: "probe-bucket" } }, 201)).bucket.name as string;
  const credential = (await as(owner, {
    method: "POST", path: `/api/v1/projects/${project}/compat/credentials`, body: { bucket, role: "editor" },
  }, 201)).private_key_id as string;
  await as(owner, { method: "POST", path: `/api/v1/workspaces/${workspace}/members`, body: { userId: "member", role: "viewer" } }, 201);
  await as(owner, { method: "POST", path: `/api/v1/workspaces/${workspace}/members`, body: { userId: "viewer", role: "viewer" } }, 201);
  // It listens to an event that no probe causes, so nothing is ever sent to it.
  const webhook = (await as(owner, {
    method: "POST", path: `/api/v1/projects/${project}/webhooks`, body: { url: "https://hooks.example.com/serve", events: ["site_host.verified"] },
  }, 201)).webhook.id as string;
  const archiveToken = (await as(owner, { method: "POST", path: `/api/v1/assets/${archive}/signed-urls`, body: {} }, 200)).token as string;
  const uploadSession = (await as(owner, {
    method: "POST", path: "/api/v1/assets/uploads", body: { filename: "up.txt", size: 5, contentType: "text/plain", sha256: createHash("sha256").update("bytes").digest("hex") },
    headers: { "X-Project-Id": project },
  }, 201)).uploadId as string;
  const bytes = new Blob(["bytes"]).stream();
  await deps.storage.put(storageKey(uploadSession, "up.txt"), bytes, "text/plain", 5);

  const credentials: Record<Caller | "owner" | "viewer", Headers> = {
    anonymous: {},
    "other tenant": other,
    "token for another asset": { "X-Serve-Token": archiveToken },
    owner,
    viewer,
  };
  const limited = (id: string) => {
    const admitted = new Set([id]);
    return appsFor({ ...deps, tenancy: admitOnly(deps.tenancy, admitted), serviceAuthorizer: new AdmittedAuthorizer(admitted) });
  };
  return {
    credentials, apps, deps,
    offList: limited("unrelated"), onList: limited(workspace),
    ids: { workspace, project, archive, file, version, job, host, bucket, credential, uploadSession, webhook, member: "member" },
  };
}

type World = Awaited<ReturnType<typeof world>>;
type Ids = World["ids"];

type OwnerControl =
  | { kind: "succeeds" }
  | { kind: "answers"; status: number }
  | { kind: "no-credential"; anonymous: number };
type Probe = { call: (ids: Ids) => Call; owner: OwnerControl; viewer: "reaches" | "refused" };

const answers = (status: number): OwnerControl => ({ kind: "answers", status });
const noCredential: OwnerControl = { kind: "no-credential", anonymous: 401 };
const get = (path: (ids: Ids) => string): Probe => ({
  call: (ids) => ({ method: "GET", path: path(ids) }), owner: { kind: "succeeds" }, viewer: "reaches",
});
const req = (method: string, path: (ids: Ids) => string, body?: (ids: Ids) => unknown, headers?: (ids: Ids) => Headers): Probe => ({
  call: (ids) => ({ method, path: path(ids), body: body?.(ids), headers: headers?.(ids) }), owner: { kind: "succeeds" }, viewer: "refused",
});

const PROBES: Record<Surface, Record<string, Probe>> = {
  api: {
    "GET /api/v1/me": get(() => "/api/v1/me"),
    "GET /api/v1/projects": get(() => "/api/v1/projects"),
    "POST /api/v1/workspaces": req("POST", () => "/api/v1/workspaces", () => ({ name: "Mine" })),
    "GET /api/v1/assets": get((i) => `/api/v1/assets?projectId=${i.project}`),
    "POST /api/v1/assets": req("POST", () => "/api/v1/assets", () => "bytes",
      (i) => ({ "X-Filename": "x.txt", "Content-Length": "5", "Content-Type": "text/plain", "X-Project-Id": i.project })),
    "POST /api/v1/assets/uploads": req("POST", () => "/api/v1/assets/uploads", () => ({ filename: "x.txt", size: 5, sha256: "0".repeat(64) }), (i) => ({ "X-Project-Id": i.project })),
    "POST /api/v1/assets/uploads/:id/complete": req("POST", (i) => `/api/v1/assets/uploads/${i.uploadSession}/complete`),
    "DELETE /api/v1/assets/uploads/:id": req("DELETE", (i) => `/api/v1/assets/uploads/${i.uploadSession}`),
    "GET /api/v1/assets/:id": get((i) => `/api/v1/assets/${i.file}`),
    "PATCH /api/v1/assets/:id": req("PATCH", (i) => `/api/v1/assets/${i.file}`, () => ({ description: "changed" })),
    "DELETE /api/v1/assets/:id": req("DELETE", (i) => `/api/v1/assets/${i.file}`),
    "POST /api/v1/assets/:id": req("POST", (i) => `/api/v1/assets/${i.file}`, () => "again",
      () => ({ "X-Filename": "data.txt", "Content-Length": "5", "Content-Type": "text/plain" })),
    "POST /api/v1/assets/:id/extract": req("POST", (i) => `/api/v1/assets/${i.archive}/extract`),
    "POST /api/v1/assets/:id/uploads": req("POST", (i) => `/api/v1/assets/${i.file}/uploads`, () => ({ filename: "x.txt", size: 5, sha256: "0".repeat(64) })),
    "GET /api/v1/assets/:id/files": get((i) => `/api/v1/assets/${i.archive}/files`),
    "GET /api/v1/assets/:id/versions": get((i) => `/api/v1/assets/${i.file}/versions`),
    "GET /api/v1/assets/:id/versions/:versionId": get((i) => `/api/v1/assets/${i.file}/versions/${i.version}`),
    "PATCH /api/v1/assets/:id/versions/:versionId": req("PATCH", (i) => `/api/v1/assets/${i.file}/versions/${i.version}`, () => ({ userMeta: { k: "v" } })),
    "DELETE /api/v1/assets/:id/versions/:versionId": req("DELETE", (i) => `/api/v1/assets/${i.file}/versions/${i.version}`),
    "PUT /api/v1/assets/:id/active-version": req("PUT", (i) => `/api/v1/assets/${i.file}/active-version`, (i) => ({ versionId: i.version })),
    "POST /api/v1/assets/:id/signed-urls": { ...req("POST", (i) => `/api/v1/assets/${i.file}/signed-urls`, () => ({})), viewer: "reaches" },
    "POST /api/v1/assets/:id/thumbnails": { ...req("POST", (i) => `/api/v1/assets/${i.file}/thumbnails`), owner: answers(422) },
    "POST /api/v1/assets/:id/versions/:versionId/thumbnails": {
      ...req("POST", (i) => `/api/v1/assets/${i.file}/versions/${i.version}/thumbnails`), owner: answers(422),
    },
    "GET /api/v1/assets/:id/hosts": get((i) => `/api/v1/assets/${i.archive}/hosts`),
    "POST /api/v1/assets/:id/hosts": req("POST", (i) => `/api/v1/assets/${i.archive}/hosts`, () => ({ hostname: "second-name" })),
    "GET /api/v1/assets/:id/hosts/:hostname": get((i) => `/api/v1/assets/${i.archive}/hosts/${i.host}`),
    "PATCH /api/v1/assets/:id/hosts/:hostname": req("PATCH", (i) => `/api/v1/assets/${i.archive}/hosts/${i.host}`, () => ({ disabled: true })),
    "DELETE /api/v1/assets/:id/hosts/:hostname": req("DELETE", (i) => `/api/v1/assets/${i.archive}/hosts/${i.host}`),
    "POST /api/v1/assets/:id/hosts/:hostname/verify": {
      ...req("POST", (i) => `/api/v1/assets/${i.archive}/hosts/${i.host}/verify`), owner: answers(400),
    },
    "GET /api/v1/jobs": get((i) => `/api/v1/jobs?projectId=${i.project}`),
    "GET /api/v1/jobs/:id": get((i) => `/api/v1/jobs/${i.job}`),
    "POST /api/v1/jobs/:id/retry": req("POST", (i) => `/api/v1/jobs/${i.job}/retry`),
    "POST /api/v1/projects": req("POST", () => "/api/v1/projects", (i) => ({ name: "Q", workspaceId: i.workspace })),
    "GET /api/v1/projects/:id": get((i) => `/api/v1/projects/${i.project}`),
    "DELETE /api/v1/projects/:id": { ...req("DELETE", (i) => `/api/v1/projects/${i.project}`), owner: answers(409) },
    "GET /api/v1/projects/:id/events": { ...get((i) => `/api/v1/projects/${i.project}/events`), viewer: "refused" },
    "GET /api/v1/projects/:id/hosts": get((i) => `/api/v1/projects/${i.project}/hosts`),
    "GET /api/v1/projects/:id/compat/buckets": get((i) => `/api/v1/projects/${i.project}/compat/buckets`),
    "POST /api/v1/projects/:id/compat/buckets": req("POST", (i) => `/api/v1/projects/${i.project}/compat/buckets`, () => ({ name: "second-bucket" })),
    "PATCH /api/v1/projects/:id/compat/buckets/:bucket": req("PATCH", (i) => `/api/v1/projects/${i.project}/compat/buckets/${i.bucket}`, () => ({ defaultObjectAccess: "public" })),
    "DELETE /api/v1/projects/:id/compat/buckets/:bucket": req("DELETE", (i) => `/api/v1/projects/${i.project}/compat/buckets/${i.bucket}`),
    "GET /api/v1/projects/:id/compat/buckets/:bucket/imports": { ...get((i) => `/api/v1/projects/${i.project}/compat/buckets/${i.bucket}/imports`), viewer: "refused" },
    "POST /api/v1/projects/:id/compat/buckets/:bucket/imports": {
      ...req("POST", (i) => `/api/v1/projects/${i.project}/compat/buckets/${i.bucket}/imports`, () => ({ keys: ["a"] })), owner: answers(409),
    },
    "GET /api/v1/projects/:id/compat/credentials": { ...get((i) => `/api/v1/projects/${i.project}/compat/credentials`), viewer: "refused" },
    "POST /api/v1/projects/:id/compat/credentials": req("POST", (i) => `/api/v1/projects/${i.project}/compat/credentials`, (i) => ({ bucket: i.bucket, role: "viewer" })),
    "DELETE /api/v1/projects/:id/compat/credentials/:credentialId": req("DELETE", (i) => `/api/v1/projects/${i.project}/compat/credentials/${i.credential}`),
    "GET /api/v1/projects/:id/webhooks": { ...get((i) => `/api/v1/projects/${i.project}/webhooks`), viewer: "refused" },
    "POST /api/v1/projects/:id/webhooks": req("POST", (i) => `/api/v1/projects/${i.project}/webhooks`, () => ({ url: "https://hooks.example.com/second", events: ["site_host.verified"] })),
    "GET /api/v1/projects/:id/webhooks/:webhookId": { ...get((i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}`), viewer: "refused" },
    "PATCH /api/v1/projects/:id/webhooks/:webhookId": req("PATCH", (i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}`, () => ({ description: "changed" })),
    "DELETE /api/v1/projects/:id/webhooks/:webhookId": req("DELETE", (i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}`),
    "POST /api/v1/projects/:id/webhooks/:webhookId/rotate-secret": req("POST", (i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}/rotate-secret`),
    "POST /api/v1/projects/:id/webhooks/:webhookId/test": req("POST", (i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}/test`, () => ({ type: "asset.created" })),
    "GET /api/v1/projects/:id/webhooks/:webhookId/deliveries": { ...get((i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}/deliveries`), viewer: "refused" },
    "POST /api/v1/projects/:id/webhooks/:webhookId/replay": req("POST", (i) => `/api/v1/projects/${i.project}/webhooks/${i.webhook}/replay`, () => ({ filter: { status: "failed" } })),
    "GET /api/v1/workspaces/:id": get((i) => `/api/v1/workspaces/${i.workspace}`),
    "DELETE /api/v1/workspaces/:id": { ...req("DELETE", (i) => `/api/v1/workspaces/${i.workspace}`), owner: answers(409) },
    "GET /api/v1/workspaces/:id/members": get((i) => `/api/v1/workspaces/${i.workspace}/members`),
    "POST /api/v1/workspaces/:id/members": req("POST", (i) => `/api/v1/workspaces/${i.workspace}/members`, () => ({ userId: "newcomer", role: "viewer" })),
    "PATCH /api/v1/workspaces/:id/members/:userId": req("PATCH", (i) => `/api/v1/workspaces/${i.workspace}/members/${i.member}`, () => ({ role: "editor" })),
    "DELETE /api/v1/workspaces/:id/members/:userId": req("DELETE", (i) => `/api/v1/workspaces/${i.workspace}/members/${i.member}`),
    "GET /files/:id": get((i) => `/files/${i.file}`),
    "GET /files/:id/": get((i) => `/files/${i.file}/`),
    "GET /files/:id/:path{[\\s\\S]+}": get((i) => `/files/${i.file}/data.txt`),
  },
  site: {
    "GET /files/:id": { ...get((i) => `/files/${i.file}`), owner: noCredential },
    "GET /files/:id/": { ...get((i) => `/files/${i.file}/`), owner: noCredential },
    "GET /files/:id/:path{[\\s\\S]+}": { ...get((i) => `/files/${i.file}/data.txt`), owner: noCredential },
  },
  gcs: Object.fromEntries(Object.entries({
    "ALL /*": (i: Ids) => ({ method: "PATCH", path: `/storage/v1/b/${i.bucket}` }),
    "DELETE /storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "DELETE", path: `/storage/v1/b/${i.bucket}/o/data.txt` }),
    "DELETE /upload/storage/v1/b/:bucket/o": (i: Ids) => ({ method: "DELETE", path: `/upload/storage/v1/b/${i.bucket}/o?upload_id=x` }),
    "GET /*": (i: Ids) => ({ method: "GET", path: `/${i.bucket}/data.txt` }),
    "GET /download/storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "GET", path: `/download/storage/v1/b/${i.bucket}/o/data.txt?alt=media` }),
    "GET /storage/v1/b/:bucket/o": (i: Ids) => ({ method: "GET", path: `/storage/v1/b/${i.bucket}/o` }),
    "GET /storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "GET", path: `/storage/v1/b/${i.bucket}/o/data.txt` }),
    "GET /storage/v1/b/:bucket/o/:object/acl": (i: Ids) => ({ method: "GET", path: `/storage/v1/b/${i.bucket}/o/data.txt/acl` }),
    "POST /storage/v1/b/:bucket/o/:object/acl": (i: Ids) => ({ method: "POST", path: `/storage/v1/b/${i.bucket}/o/data.txt/acl`, body: { entity: "allUsers", role: "READER" } }),
    "GET /storage/v1/b/:bucket/o/:object/acl/:entity": (i: Ids) => ({ method: "GET", path: `/storage/v1/b/${i.bucket}/o/data.txt/acl/allUsers` }),
    "PUT /storage/v1/b/:bucket/o/:object/acl/:entity": (i: Ids) => ({ method: "PUT", path: `/storage/v1/b/${i.bucket}/o/data.txt/acl/allUsers`, body: { entity: "allUsers", role: "READER" } }),
    "PATCH /storage/v1/b/:bucket/o/:object/acl/:entity": (i: Ids) => ({ method: "PATCH", path: `/storage/v1/b/${i.bucket}/o/data.txt/acl/allUsers`, body: { entity: "allUsers", role: "READER" } }),
    "DELETE /storage/v1/b/:bucket/o/:object/acl/:entity": (i: Ids) => ({ method: "DELETE", path: `/storage/v1/b/${i.bucket}/o/data.txt/acl/allUsers` }),
    "PATCH /storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "PATCH", path: `/storage/v1/b/${i.bucket}/o/data.txt`, body: {} }),
    "PUT /storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "PUT", path: `/storage/v1/b/${i.bucket}/o/data.txt`, body: {} }),
    "POST /storage/v1/b/:bucket/o/:object/copyTo/b/:toBucket/o/:toObject": (i: Ids) => ({ method: "POST", path: `/storage/v1/b/${i.bucket}/o/data.txt/copyTo/b/${i.bucket}/o/x.txt` }),
    "POST /storage/v1/b/:bucket/o/:object/rewriteTo/b/:toBucket/o/:toObject": (i: Ids) => ({ method: "POST", path: `/storage/v1/b/${i.bucket}/o/data.txt/rewriteTo/b/${i.bucket}/o/x.txt` }),
    "POST /upload/storage/v1/b/:bucket/o": (i: Ids) => ({ method: "POST", path: `/upload/storage/v1/b/${i.bucket}/o?uploadType=media&name=x.txt`, body: "bytes" }),
    "PUT /*": (i: Ids) => ({ method: "PUT", path: `/${i.bucket}/x.txt`, body: "bytes" }),
    "PUT /upload/storage/v1/b/:bucket/o": (i: Ids) => ({ method: "PUT", path: `/upload/storage/v1/b/${i.bucket}/o?upload_id=x`, body: "bytes" }),
  }).map(([route, call]): [string, Probe] => [
    route, { call: (i: Ids) => ({ ...call(i), host: GCS_HOST }), owner: noCredential, viewer: "refused" },
  ])),
  s3: {
    "ALL /*": {
      call: (i) => ({ method: "GET", path: `/${i.bucket}/data.txt`, host: S3_HOST }), owner: { kind: "no-credential", anonymous: 403 }, viewer: "refused",
    },
  },
};

const TODAY = new Date().toISOString().slice(0, 10);

// A gap stays visible while the suite stays green; the entry fails once it expires or the route is fixed.
const KNOWN_GAPS: Record<string, { caller: Caller | "viewer"; until: string }> = {};

const REFUSALS = [401, 403, 404];
const BROKEN: Record<Expectation, string> = { refused: "reached", scoped: "saw seeded rows from" };

function seededIds(ids: Ids): string[] {
  return [ids.workspace, ids.project, ids.archive, ids.file, ids.version];
}

function meets(expectation: Expectation, res: Response, ids: Ids): boolean {
  if (expectation === "refused") return REFUSALS.includes(res.status);
  const reached = res.status >= 200 && res.status < 300;
  return !(reached && seededIds(ids).some((id) => res.text.includes(id)));
}

function expectOffList({ path }: Call, expected: Expectation, res: Response, ids: Ids) {
  if (expected === "refused") {
    expect(REFUSALS, "owner off the list").toContain(res.status);
    return;
  }
  if (path === "/api/v1/me" || path === "/api/v1/projects") {
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual(path === "/api/v1/me" ? { user: { sub: "owner" }, workspaces: [] } : { projects: [] });
    return;
  }
  if (path.includes(ids.project) || path.includes(ids.workspace)) {
    expect(res.status).toBe(404);
    return;
  }
  expect(res.status).toBeGreaterThanOrEqual(200);
  expect(res.status).toBeLessThan(300);
  expect(meets("scoped", res, ids)).toBe(true);
}

function meetsControl(control: Exclude<OwnerControl, { kind: "no-credential" }>, status: number): boolean {
  return control.kind === "succeeds" ? status >= 200 && status < 300 : status === control.status;
}

const missingIds = (ids: Ids) => ({
  ...ids, file: "absent", archive: "absent", job: "absent", uploadSession: "absent", project: "absent", workspace: "absent",
});

function expectProblem(res: Response, status: number, code: string) {
  expect(res.status, res.text).toBe(status);
  expect(res.headers["content-type"]).toBe("application/problem+json");
  const body = JSON.parse(res.text);
  expect(body).toEqual(withDetail(expect.any(String), res.status));
  expect(body).toHaveProperty("code", code);
}

test("another session's assets, jobs and uploads answer like missing ones", async () => {
  const { apps: { api: app }, ids } = await world(true);
  const create = () => send(app, {
    method: "POST", path: "/api/v1/assets", body: "PK\x03\x04",
    headers: { "X-Filename": "site.zip", "Content-Type": "application/zip", "Content-Length": "4", "X-Skip-Extraction": "true" },
  });
  const own = await create();
  const other = await create();
  const headers = { "X-Session-Id": own.headers["x-session-id"] };
  const stranger = { "X-Session-Id": other.headers["x-session-id"] };
  expect(headers["X-Session-Id"]).toBeTruthy();
  expect(stranger["X-Session-Id"]).toBeTruthy();
  const archive = JSON.parse(own.text).asset.id;
  const job = await send(app, { method: "POST", path: `/api/v1/assets/${archive}/extract`, headers });
  const upload = await send(app, { ...PROBES.api["POST /api/v1/assets/uploads"].call(ids), headers });
  expect([own.status, other.status, job.status, upload.status]).toEqual([201, 201, 201, 201]);
  const targets = { ...ids, archive, file: archive, job: JSON.parse(job.text).job.id, uploadSession: JSON.parse(upload.text).uploadId };
  for (const [route, probe] of Object.entries(PROBES.api)) {
    if (!/\/api\/v1\/(assets|jobs)\/(uploads\/)?:id/.test(route)) continue;
    const ask = (i: Ids, caller: Headers) => {
      const call = probe.call(i);
      return send(app, { ...call, headers: { ...call.headers, ...caller } });
    };
    const missing = await ask(missingIds(targets), stranger);
    expect(missing.status, route).toBe(404);
    expect(await ask(targets, stranger), route).toEqual(missing);
    if (route.endsWith("/complete")) {
      expect(await ask(targets, headers)).toEqual(missing);
      expect(JSON.parse(missing.text).detail).toBe("Upload session not found or file not yet uploaded");
    }
  }
});

test("a child outside its parent answers like a missing child", async () => {
  const { apps, credentials, ids } = await world();
  const request = (call: Call) => send(apps.api, { ...call, headers: credentials.owner });
  const workspace = JSON.parse((await request({ method: "POST", path: "/api/v1/workspaces", body: { name: "Second" } })).text).workspace.id;
  const project = await request({ method: "POST", path: "/api/v1/projects", body: { name: "Second", workspaceId: workspace } });
  const parents = { ...ids, file: ids.archive, archive: ids.file, workspace, project: JSON.parse(project.text).project.id };
  const absent = { ...parents, version: "absent", member: "absent", host: "absent", bucket: "absent", webhook: "absent", credential: "absent" };
  const children: Record<string, string> = {
    versionId: "version", userId: "member", hostname: "host", bucket: "bucket", webhookId: "webhook", credentialId: "credential",
    "PUT /api/v1/assets/:id/active-version": "version", "POST /api/v1/projects/:id/compat/credentials": "bucket",
  };
  for (const [route, probe] of Object.entries(PROBES.api)) {
    const child = children[route.match(/:id\/.*?:(\w+)/)?.[1] ?? route];
    if (!child) continue;
    const missing = await request(probe.call(absent));
    expect(await request(probe.call(parents)), route).toEqual(missing);
    expectProblem(missing, 404, child + "_not_found");
  }
  for (const access of [undefined, "restricted"]) {
    const patch = (activeVersionId: string) => request({
      method: "PATCH", path: `/api/v1/assets/${parents.file}`, body: { activeVersionId, access },
    });
    const missing = await patch("absent");
    expect(await patch(ids.version)).toEqual(missing);
    expectProblem(missing, 404, "version_not_found");
  }
});

test("a signed-in upload needs a project", async () => {
  const { apps, credentials, ids } = await world();
  for (const route of ["POST /api/v1/assets", "POST /api/v1/assets/uploads"]) {
    const call = PROBES.api[route].call(ids);
    delete call.headers!["X-Project-Id"];
    expectProblem(await send(apps.api, { ...call, headers: { ...call.headers, ...credentials.owner } }), 400, "project_required");
  }
});

describe("route policy probe", () => {
  const routes = (["api", "site", "gcs", "s3"] as const).flatMap((surface) =>
    Object.entries(policy[surface]).flatMap(([route, cls]) => {
      const rule: ClassRule = CLASSES[cls];
      return rule ? [{ surface, route, cls, rule }] : [];
    }));

  for (const { surface, route, cls, rule } of routes) test(`${surface} ${route} (${cls})`, async () => {
    const probe = PROBES[surface][route];
    expect(probe, `add a probe for ${surface} ${route}`).toBeDefined();
    const w = await world();
    const app = w.apps[surface];
    const call = probe.call(w.ids);
    const as = (headers: Headers, target = app) => send(target, { ...call, headers: { ...headers, ...call.headers } });

    const checks: { caller: Caller | "viewer"; broke: string; met: boolean; res: Response }[] = [];
    for (const [caller, expectation] of Object.entries(rule.callers) as [Caller, Expectation][]) {
      const res = await as(w.credentials[caller]);
      checks.push({ caller, broke: BROKEN[expectation], met: meets(expectation, res, w.ids), res });
    }

    const control = probe.owner;
    if (rule.viewer && control.kind !== "no-credential") {
      const res = await as(w.credentials.viewer);
      const met = probe.viewer === "refused" ? REFUSALS.includes(res.status) : meetsControl(control, res.status);
      checks.push({ caller: "viewer", broke: probe.viewer === "refused" ? BROKEN.refused : "was refused by", met, res });
    }

    const gap = KNOWN_GAPS[`${surface} ${route}`];
    for (const { caller, broke, met, res } of checks) {
      if (gap?.caller === caller) {
        expect(TODAY <= gap.until, `known gap on ${route} expired ${gap.until}`).toBe(true);
        expect(met, `${route} now holds for ${caller}; drop its KNOWN_GAPS entry`).toBe(false);
      } else {
        expect(met, `${caller} ${broke} ${route}: ${res.status} ${res.text.slice(0, 200)}`).toBe(true);
      }
      if (call.path.startsWith("/api/v1/")) {
        expectDeclared(route, res, caller === "anonymous" && !w.deps.anonymousUploadEnabled);
        if (res.status === 401) expectProblem(res, 401, "authentication_required");
        if (res.status === 403) {
          expect(caller).toBe("viewer");
          expectProblem(res, 403, "permission_denied");
        }
        if ((caller === "other tenant" && route.includes(":id")) || res.status === 404) {
          const absent = probe.call(missingIds(w.ids));
          const missing = await send(app, { ...absent, headers: { ...w.credentials[caller], ...absent.headers } });
          expect(res, caller).toEqual(missing);
          const kind = route.match(/\/(\w+)s\/:id/)?.[1] ?? (route === "POST /api/v1/projects" ? "workspace" : "project");
          expectProblem(res, 404, kind + "_not_found");
        }
      }
    }

    const asOwner = (apps: World["apps"]) => as(w.credentials.owner, apps[surface]);
    const offList = await asOwner(w.offList);
    if (control.kind === "no-credential") {
      const anonymous = checks.find((check) => check.caller === "anonymous");
      expect(anonymous?.res.status, `${route} never reached its credential check`).toBe(control.anonymous);
      const status = surface === "s3" ? 400 : 401;
      expect([offList.status, (await asOwner(w.onList)).status]).toEqual([status, status]);
      return;
    }

    if (call.method !== "GET" && call.path.startsWith("/api/v1/workspaces")) {
      expect(offList.status).toBe(405);
      expect(meetsControl(control, (await asOwner(w.apps)).status), "local owner control").toBe(true);
      expect((await asOwner(w.onList)).status).toBe(405);
      return;
    }

    expectOffList(call, rule.callers["other tenant"], offList, w.ids);
    const owner = await asOwner(w.onList);
    if (call.path.startsWith("/api/v1/")) expectDeclared(route, owner);
    expect(meetsControl(control, owner.status), `owner on the list for ${route}: ${owner.status} ${owner.text.slice(0, 200)}`).toBe(true);
  });
});

test("API errors across every route class", async () => {
  const { apps, credentials, ids } = await world();
  await checkApiErrors(async (path, init) => apps.api.request(BASE_URL + path, init), credentials.owner, ids.project);
});

const { doc, operations, parameters, expectDeclared } = routeContracts();

test("the sign-in requirement matches the route class and anonymous response", async () => {
  const { apps, ids } = await world(true);
  for (const { route, op } of operations) {
    const cls = policy.api[route];
    const signedIn = cls === "signed-in" || cls === "workspace-role" || (cls === "project-role" && !route.includes("/assets"));
    const call = PROBES.api[route].call(ids);
    const res = await send(apps.api, call);
    expect(res.status === 401, route).toBe(signedIn);
    expect(op.responses, route).toHaveProperty("400");
    expectDeclared(route, res);
    expect(op.security ?? doc.security, route).toEqual(signedIn ? [{ bearerAuth: [] }] : [{ bearerAuth: [] }, { sessionId: [] }, {}]);
    const malformed = await send(apps.api, { ...call, headers: { ...call.headers, "X-Session-Id": "bad" } });
    expectProblem(malformed, 401, "invalid_session");
    expectDeclared(route, malformed);
  }
});

test("each operation accepts its documented query parameters", async () => {
  const { apps, credentials, ids } = await world();
  const examples: Record<string, string> = {
    projectId: ids.project, workspaceId: ids.workspace, assetId: ids.file, type: "asset.created", order: "desc",
    limit: "1", after: "2025-01-01T00:00:00Z", before: "2026-01-01T00:00:00Z", status: "failed", prefix: "dir",
    released: "true",
  };
  for (const { route, op } of operations) {
    const call = PROBES.api[route].call(ids);
    for (const { name } of parameters(op).filter((p) => p.in === "query")) {
      const value = name === "cursor" ? (route.endsWith("/events") ? encodeEventCursor("desc", 0) : btoa("1:id")) : examples[name];
      expect(value, route + " " + name).toBeDefined();
      const path = call.path.split("?")[0] + "?" + new URLSearchParams({ [name]: value });
      const res = await send(apps.api, { ...call, path, headers: credentials.owner });
      expect(res.status, route + " " + name).toBe(200);
    }
  }
});

test.each(operations)("$route refuses an unknown query name and unsupported write headers", async ({ route }) => {
  const { apps, credentials, ids } = await world();
  const call = PROBES.api[route].call(ids);
  const headers = { ...credentials.owner, ...call.headers };
  const path = call.path.split("?")[0] + "?projectid=private-value";
  const res = await send(apps.api, { ...call, path, headers });
  expectProblem(res, 400, "invalid_request");
  expectDeclared(route, res);
  expect(JSON.parse(res.text).errors).toEqual([{ field: "projectid", code: "unrecognized_keys", detail: "Unknown field." }]);
  expect(res.text).not.toContain("private-value");
  if (call.method === "GET") return;
  for (const field of ["If-Match", "Idempotency-Key"]) {
    const refused = await send(apps.api, { ...call, headers: { ...headers, [field]: "private-value" } });
    expectProblem(refused, 400, "invalid_request");
    expectDeclared(route, refused);
    expect(JSON.parse(refused.text).errors).toEqual([{ field, code: "not_supported", detail: expect.stringMatching(/not.*support.*not carried out/i) }]);
    expect(refused.text).not.toContain("private-value");
  }
});

test("query errors follow sign-in and the webhook guard but precede event access", async () => {
  const { apps, credentials, ids } = await world();
  for (const query of ["limit=1&limit=2", "extra=x"]) {
    for (const suffix of ["events", `webhooks/${ids.webhook}/deliveries`]) {
      const request = (project: string, headers: Headers) => send(apps.api, {
        method: "GET", path: `/api/v1/projects/${project}/${suffix}?${query}`, headers,
      });
      expectProblem(await request(ids.project, { Authorization: "invalid" }), 401, "invalid_token");
      expectProblem(await request(ids.project, { "X-Session-Id": "invalid" }), 401, "invalid_session");
      const hidden = await request(ids.project, credentials["other tenant"]);
      expect(hidden).toEqual(await request("absent", credentials["other tenant"]));
      if (suffix === "events") expectProblem(hidden, 400, "invalid_request");
      else expectProblem(hidden, 404, "project_not_found");
    }
  }
});

test("the webhook guard preserves denials on the collection and its children", async () => {
  const { apps, credentials, ids, deps } = await world();
  const disabled = appsFor({ ...deps, webhooks: null }).api;
  const headers = credentials.owner;
  const created = await send(apps.api, { method: "POST", path: "/api/v1/projects", headers, body: { name: "Empty", workspaceId: ids.workspace } });
  const deleted = JSON.parse(created.text).project.id;
  expect((await send(apps.api, { method: "DELETE", path: "/api/v1/projects/" + deleted, headers })).status).toBe(204);
  for (const suffix of ["", `/${ids.webhook}/deliveries`]) {
    for (const project of [ids.project, deleted, "absent"]) {
      const path = `/api/v1/projects/${project}/webhooks${suffix}`;
      const denied = async (app: Hono<never>, headers: Headers, status: number, code: string) => {
        const call = { method: "GET", path, headers };
        const plain = await send(app, call);
        expectProblem(plain, status, code);
        expect(await send(app, { ...call, path: path + "?extra=x" })).toEqual(plain);
      };
      await denied(disabled, headers, 501, "webhooks_unavailable");
      await denied(apps.api, {}, 401, "authentication_required");
      await denied(apps.api, credentials["other tenant"], 404, "project_not_found");
      if (project === ids.project) await denied(apps.api, credentials.viewer, 403, "permission_denied");
      else await denied(apps.api, headers, 404, "project_not_found");
    }
  }
});

test("the body limit runs before webhook permission checks", async () => {
  const { apps, credentials, ids } = await world();
  const headers = credentials.owner;
  const check = vi.spyOn(access, "authorizeProject");
  try {
    const path = `/api/v1/projects/${ids.project}/webhooks?extra=x`;
    const body = "x".repeat(MAX_BODY_BYTES + 1);
    expectProblem(await send(apps.api, { method: "POST", path, body }), 401, "authentication_required");
    expectProblem(await send(apps.api, { method: "POST", path, headers, body }), 413, "body_too_large");
    expect(check).not.toHaveBeenCalled();
  } finally {
    check.mockRestore();
  }
});

test.each(operations.filter(({ route }) => route.includes("/webhooks")))(
  "each webhook request checks permission once for $route", async ({ route, op }) => {
    const { apps, credentials, ids } = await world();
    const call = PROBES.api[route].call(ids);
    const success = Object.keys(op.responses).find((code) => code.startsWith("2"));
    const check = vi.spyOn(access, "authorizeProject");
    try {
      for (const [path, status] of [[call.path + "?extra=x", 400], [call.path, Number(success)]] as const) {
        check.mockClear();
        const res = await send(apps.api, { ...call, path, headers: credentials.owner });
        expect(res.status).toBe(status);
        expect(check).toHaveBeenCalledExactlyOnceWith(expect.anything(), ids.project, "manage_webhooks");
      }
    } finally {
      check.mockRestore();
    }
  },
);

test("refused writes leave an asset unchanged and create no anonymous session", async () => {
  const { apps, credentials, ids, deps } = await world(true);
  const save = vi.spyOn(deps.sessions, "save");
  const path = "/api/v1/assets/" + ids.file;
  const read = () => send(apps.api, { method: "GET", path, headers: credentials.owner });
  const before = await read();
  expect(before.status).toBe(200);
  for (const field of ["If-Match", "Idempotency-Key", ""]) {
    const headers = field ? { [field]: "" } : {};
    const query = field ? "" : "?x";
    const res = await send(apps.api, { method: "DELETE", path: path + query, headers: { ...headers, ...credentials.owner } });
    expectProblem(res, 400, "invalid_request");
    const upload = await send(apps.api, { method: "POST", path: "/api/v1/assets" + query, body: "a",
      headers: { ...headers, "X-Filename": "file.txt", "Content-Length": "1" } });
    expectProblem(upload, 400, "invalid_request");
    expect(upload.headers["x-session-id"]).toBeUndefined();
  }
  expect(await read()).toEqual(before);
  expect(save).not.toHaveBeenCalled();
});

const jsonRoutes = Object.entries(doc.paths).flatMap(([path, methods]) =>
  Object.entries(methods).filter(([, op]) => op.requestBody?.content["application/json"])
    .map(([method]) => method.toUpperCase() + " " + path.replace(/\{(\w+)\}/g, ":$1")));

function jsonCall(route: string, ids: Ids) {
  const call = PROBES.api[route].call(ids);
  if (route.endsWith("/complete")) return { ...call, body: { parts: [{ partNumber: 1, etag: "tag" }] } };
  if (route.endsWith("/buckets")) return { ...call, body: { name: "second-bucket", mount: { prefix: "", depth: 1, strip: "none" } } };
  if (route === "PATCH /api/v1/assets/:id") return { ...call, body: { description: "changed", userMeta: { custom: { key: true } } } };
  if (typeof call.body !== "object" || call.body === null) throw new Error(`Add a JSON body for ${route}`);
  return { ...call, body: call.body };
}

const profileJson = 'application/json; profile="urn:example:a,b"';
const jsonTypes = [
  profileJson, "application/json; charset=utf-8, text/plain",
  "application/json", "application/json; charset=utf-8", "Application/JSON", "application/merge-patch+json",
  "application/json;", "application/json ; charset=utf-8", "application/foo_bar+json",
];

test.each(jsonRoutes)("%s checks the media type before parsing JSON", async (route) => {
  const { apps, credentials, ids, deps } = await world();
  const { method, path, headers, body } = jsonCall(route, ids);
  const request = (type?: string, text?: string) => apps.api.request(BASE_URL + path, {
    method, headers: { ...credentials.owner, ...headers, ...(type && { "Content-Type": type }) },
    body: text === undefined ? undefined : new TextEncoder().encode(text),
  });
  for (const type of jsonTypes) {
    await expectHttpProblem(await request(type, "{"), 400, "invalid_json");
    await expectHttpProblem(await request(type, JSON.stringify({ ...body, extra: 1 })), 400, "invalid_request", "extra");
  }
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=test",
    "text/plain; x=application/json", "application/jsonp", "application/json, text/plain", undefined]) {
    const refused = await expectHttpProblem(await request(type, JSON.stringify(body)), 415, "unsupported_media_type");
    expect(refused).toMatchObject({ title: "Unsupported Media Type" });
  }
  for (const type of ["application/json", profileJson]) await expectHttpProblem(await request(type, ""), 400, "invalid_json");
  if (route.endsWith("/complete")) expect(await deps.uploadSessions.find(ids.uploadSession)).toBeTruthy();
  for (const res of [await request(), await request("text/plain", "")]) {
    if (route.endsWith("/signed-urls")) expect(res.status).toBe(200);
    else if (route.endsWith("/complete")) expect(res.status).toBe(201);
    else await expectHttpProblem(res, 400, "invalid_request", "body");
  }
  if (route.endsWith("/complete")) {
    await expectHttpProblem(await request("text/plain", "{}"), 415, "unsupported_media_type");
    await expectHttpProblem(await request("Application/JSON", "{"), 400, "invalid_json");
    await expectHttpProblem(await request("application/merge-patch+json", '{"unknown":1}'), 400, "invalid_request", "unknown");
  }
});

test("only operations that take JSON or a file declare 415 and only minting and completion allow absent JSON", () => {
  for (const { route, op } of operations) {
    const json = !!op.requestBody?.content["application/json"];
    expect(415 in op.responses, route).toBe(json || !!op.requestBody?.content["*/*"]);
    if (json) expect(op.requestBody?.required, route).toBe(!route.endsWith("/signed-urls") && !route.endsWith("/complete"));
  }
});

test.each(operations.filter(({ route, op }) => !route.startsWith("GET ") && !op.requestBody))(
  "$route rejects one byte and accepts an empty stream", async ({ route }) => {
    const probe = PROBES.api[route];
    for (const empty of [undefined, new Uint8Array(), new ReadableStream({ start(c) { c.close(); } })]) {
      const { apps, credentials, ids } = await world();
      const { method, path } = probe.call(ids);
      const request = (body?: BodyInit, headers: Headers = {}) =>
        apps.api.request(BASE_URL + path, { method, headers: { ...credentials.owner, ...headers }, body, duplex: "half" } as RequestInit);
      const refused = await request("x", { "Content-Length": "0" });
      expect(refused.status).toBe(400);
      await expectHttpProblem(refused, 400, "invalid_request", "body");
      const headers: Headers = {};
      if (empty) headers["Content-Type"] = "application/json";
      if (empty instanceof Uint8Array) headers["Content-Length"] = "0";
      const res = await request(empty, headers);
      expect(probe.owner.kind !== "no-credential" && meetsControl(probe.owner, res.status), route + " " + res.status).toBe(true);
    }
  },
);

test("media errors preserve permissions and leave the asset and open upload untouched", async () => {
  const { apps, credentials, ids, deps } = await world();
  const path = "/api/v1/assets/" + ids.file;
  const headers = credentials.owner;
  const read = () => send(apps.api, { method: "GET", path, headers });
  const before = await read();
  expectProblem(await send(apps.api, { method: "PATCH", path, headers, body: '{"description":"changed"}' }), 415, "unsupported_media_type");
  expectProblem(await send(apps.api, { method: "DELETE", path, headers, body: {} }), 400, "invalid_request");
  expect(await read()).toEqual(before);
  const complete = `/api/v1/assets/uploads/${ids.uploadSession}/complete`;
  const other = credentials["other tenant"];
  for (const body of ["{}", undefined]) {
    const call = { method: "POST", path: complete, body };
    expectProblem(await send(apps.api, { ...call, headers: other }), 404, "upload_not_found");
    expect((await send(apps.api, { ...call, headers })).status).toBe(body ? 415 : 201);
    expect(!!await deps.uploadSessions.find(ids.uploadSession)).toBe(!!body);
  }
  expectProblem(await send(apps.api, { method: "POST", path: complete, headers: other, body: "{}" }), 404, "upload_not_found");
  expectProblem(await send(apps.api, { method: "POST", path: `/api/v1/projects/${ids.project}/webhooks`, headers: other, body: "{}" }), 404, "project_not_found");
});

test.each(jsonRoutes)("%s refuses unknown fields without changing access checks", async (route) => {
  const { apps, credentials, ids } = await world();
  const call = jsonCall(route, ids);
  const extra = { ...call.body, acess: "private-value" };
  const request = (headers: Headers, body: object, target = call) => send(apps.api, {
    ...target, headers: { ...headers, ...target.headers }, body,
  });
  const invalid = { Authorization: "invalid" };
  const denied = await request(invalid, call.body);
  expectProblem(denied, 401, "invalid_token");
  expect(await request(invalid, extra)).toEqual(denied);

  const other = credentials["other tenant"];
  if (route.includes("/webhooks") || route.endsWith("/complete")) {
    const hidden = await request(other, call.body);
    expect(hidden.status).toBe(404);
    expect(await request(other, extra)).toEqual(hidden);
  } else if (!route.endsWith("/workspaces")) {
    const hidden = await request(other, extra);
    expectProblem(hidden, 400, "invalid_request");
    const absent = jsonCall(route, missingIds(ids));
    expect(await request(other, { ...absent.body, acess: "private-value" }, absent)).toEqual(hidden);
  }

  const refused = await request(credentials.owner, extra);
  expectProblem(refused, 400, "invalid_request");
  expect(JSON.parse(refused.text).errors).toMatchObject([{ code: "unrecognized_keys", field: "acess" }]);
  expect(refused.text).not.toContain("private-value");

  for (const [name, item] of Object.entries(call.body)) {
    if (!item || typeof item !== "object" || name === "userMeta") continue;
    const array = Array.isArray(item);
    const child = array ? item[0] : item;
    if (typeof child !== "object") continue;
    const changed = { ...child, size: 7 };
    const nested = await request(credentials.owner, { ...call.body, [name]: array ? [changed] : changed });
    expectProblem(nested, 400, "invalid_request");
    expect(JSON.parse(nested.text).errors).toMatchObject([{ code: "unrecognized_keys", field: name + (array ? ".0.size" : ".size") }]);
  }

  const accepted = await request(credentials.owner, call.body);
  if (route.endsWith("/imports")) expectProblem(accepted, 409, "bucket_without_upstream");
  else if (route.endsWith("/test") || route.endsWith("/replay")) expect(accepted.status).toBe(202);
  else if (call.method === "POST" && !route.endsWith("/signed-urls")) expect(accepted.status).toBe(201);
  else expect(accepted.status).toBe(200);
});

test("upload completion bounds errors across parts and names each unknown field", async () => {
  const { apps, credentials, ids } = await world();
  const call = jsonCall("POST /api/v1/assets/uploads/:id/complete", ids);
  const parts = Array.from({ length: 11 }, (_, i) => ({ partNumber: i + 1, etag: "tag", size: 4, extra: 5 }));
  const res = await send(apps.api, { ...call, headers: credentials.owner, body: { parts: [...parts, null] } });
  expectProblem(res, 400, "invalid_request");
  expect(JSON.parse(res.text).errors).toMatchObject(parts.slice(0, 10).flatMap((_, i) =>
    ["size", "extra"].map((key) => ({ field: `parts.${i}.${key}`, code: "unrecognized_keys" }))));
});

test("refused changes leave the asset, members and webhooks intact", async () => {
  const { apps, credentials, ids } = await world();
  const headers = credentials.owner;
  const snapshot = async () => Promise.all([`assets/${ids.file}`, `workspaces/${ids.workspace}/members`, `projects/${ids.project}/webhooks`]
    .map(async (path) => {
      const res = await send(apps.api, { method: "GET", path: "/api/v1/" + path, headers });
      expect(res.status).toBe(200);
      return res.text;
    }));
  const before = await snapshot();
  for (const route of ["PATCH /api/v1/assets/:id", "POST /api/v1/workspaces/:id/members", "PATCH /api/v1/workspaces/:id/members/:userId",
    "POST /api/v1/projects/:id/webhooks", "PATCH /api/v1/projects/:id/webhooks/:webhookId"]) {
    const call = jsonCall(route, ids);
    expectProblem(await send(apps.api, { ...call, headers, body: { ...call.body, extra: true } }), 400, "invalid_request");
  }
  expect(await snapshot()).toEqual(before);
});

test.each(["x", "🌍"])("a new member ID can have 255 copies of %s", async (char) => {
  const { apps, credentials, ids } = await world();
  const add = (length: number) => send(apps.api, {
    method: "POST", path: `/api/v1/workspaces/${ids.workspace}/members`, headers: credentials.owner,
    body: { userId: char.repeat(length), role: "viewer" },
  });
  const refused = await add(256);
  expectProblem(refused, 400, "invalid_request");
  expect(JSON.parse(refused.text).errors).toMatchObject([{ field: "userId", code: "too_big" }]);
  expect((await add(255)).status).toBe(201);
});

describe("REST request validation", () => {
  const validators = createApp(runtimeDeps()).routes.flatMap(({ method, path, handler }) => {
    if (!path.startsWith("/api/v1/")) return [];
    const meta: HandlerUniqueProperty | undefined = Reflect.get(findTargetHandler(handler), uniqueSymbol);
    if (!meta || !("target" in meta)) return [];
    return [{ route: `${method} ${path}`, target: meta.target, handler }];
  });

  test("the registered validators cover the documented inputs", () => {
    const expected: string[] = [];
    for (const [path, methods] of Object.entries(doc.paths)) {
      if (!path.startsWith("/api/v1/")) continue;
      for (const [method, op] of Object.entries(methods)) {
        const route = method.toUpperCase() + " " + path.replace(/\{(\w+)\}/g, ":$1");
        if (path.includes("{")) expected.push(`${route} param`);
        if (parameters(op).some((p) => p.in === "query")) expected.push(`${route} query`);
        // Upload completion reads parts by hand after authorizing the session.
        if (op.requestBody?.content["application/json"] && route !== "POST /api/v1/assets/uploads/:id/complete") {
          expected.push(`${route} json`);
        }
      }
    }
    expect(validators.length).toBeGreaterThan(0);
    expect(validators.map(({ route, target }) => `${route} ${target}`).sort()).toEqual(expected.sort());
  });

  test.each(validators)("$route rejects an invalid $target", async ({ handler, target, route }) => {
    const app = new Hono<AppEnv>();
    app.post("/", handler, (c) => c.body(null, 204));
    const res = await app.request("/?limit=x&limit=y&prefix=x&prefix=y&workspaceId=x&workspaceId=y&released=x&released=y", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "[]",
    });
    const hint = target === "query" ? `Add a repeated query parameter from the schema for ${route}` : route;
    expect(res.status, hint).toBe(400);
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await res.json()).toMatchObject({ status: 400, code: "invalid_request" });
  });
});

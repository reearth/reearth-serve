import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { Hono } from "hono";
import { inspectRoutes } from "hono/dev";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { createApp, siteApp } from "./app";
import { gcsApp } from "./compat/gcs/app";
import type { Deps } from "./types";
import { buildNodeRuntime } from "../runtime/node/deps";
import { MemoryDnsResolver } from "../adapters/memory/dns";
import { SIGNING_SECRET } from "../adapters/memory/fixture";

/**
 * Every route the three routers register, each with the access class it is
 * meant to have, and a probe that holds each class to it.
 *
 * - `public`: anyone, not probed.
 * - `session`: any caller; a 2xx answer is scoped to the caller and never
 *   names another workspace's rows.
 * - `asset-role`: an owned asset or job row (its anonymous session, or a
 *   member of its project).
 * - `project-role`, `workspace-role`: a member of that project's workspace.
 * - `compat-credential`: a compat access token or a signed URL.
 * - `internal-secret`: the internal API secret; recorded, not probed.
 */
const ROUTE_CLASSES = [
  "public", "session", "asset-role", "project-role", "workspace-role", "compat-credential", "internal-secret",
] as const;
type RouteClass = (typeof ROUTE_CLASSES)[number];
type Surface = "api" | "site" | "gcs";
type Policy = Record<Surface, Record<string, RouteClass>>;

const SNAPSHOT = new URL("./route-policy.snapshot.json", import.meta.url);
const UNCLASSIFIED = "unclassified";

const ISSUER = "https://issuer.example.test/";
const TOKEN_SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const BASE_URL = "https://serve.example.test";
const SITE_SUFFIX = ".sites.example.net";
const GCS_HOST = "gcs.example.test";
const INTERNAL_SECRET = "internal-api-secret";

function runtimeDeps(): Deps {
  const { deps } = buildNodeRuntime({
    BASE_URL,
    SIGNING_SECRET,
    COMPAT_GCS_HOST: GCS_HOST,
    INTERNAL_API_SECRET: INTERNAL_SECRET,
    DELIVERY_TOKEN_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }),
  });
  return {
    ...deps,
    auth: { issuer: ISSUER, jwks: (async () => TOKEN_SECRET) as unknown as JWTVerifyGetKey },
    dns: new MemoryDnsResolver(),
    siteHostSuffix: SITE_SUFFIX,
  };
}

function routesOf(app: Hono<never>): string[] {
  const keys = inspectRoutes(app).filter((r) => !r.isMiddleware).map((r) => `${r.method} ${r.path}`);
  return [...new Set(keys)].sort();
}

function registeredRoutes(): Record<Surface, string[]> {
  const deps = runtimeDeps();
  return {
    api: routesOf(createApp(deps) as unknown as Hono<never>),
    site: routesOf(siteApp(deps) as unknown as Hono<never>),
    gcs: routesOf(gcsApp(deps, `https://${GCS_HOST}`) as unknown as Hono<never>),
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
  for (const surface of Object.keys(registered) as Surface[]) {
    test(`${surface}: every registered route has a class, and every class a route`, () => {
      const declared = Object.keys(policy[surface] ?? {}).sort();
      expect(registered[surface], "routes changed; rerun with UPDATE_ROUTE_POLICY=1 and classify the new ones")
        .toEqual(declared);
      const unclassified = declared.filter((r) => !ROUTE_CLASSES.includes(policy[surface][r]));
      expect(unclassified, "set a class from ROUTE_CLASSES for each").toEqual([]);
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

async function send(app: Hono<never>, call: Call): Promise<{ status: number; text: string }> {
  const json = call.body !== undefined && typeof call.body !== "string";
  const res = await app.request(`https://${call.host ?? "serve.example.test"}${call.path}`, {
    method: call.method,
    headers: { ...(json && { "Content-Type": "application/json" }), ...(call.host && { Host: call.host }), ...call.headers },
    body: call.body === undefined ? undefined : json ? JSON.stringify(call.body) : call.body as string,
  });
  return { status: res.status, text: await res.text() };
}

/**
 * One workspace with a project that holds an archive asset, a restricted file
 * asset with a second version, an extraction job, a site host, a compat bucket
 * and credential, and a second member. A second user owns a workspace of their
 * own and nothing else. Every row is created through the API by its owner.
 */
async function world() {
  const deps = runtimeDeps();
  const app = createApp(deps) as unknown as Hono<never>;
  const owner = await bearer("owner");
  const other = await bearer("other-tenant");
  const as = async (headers: Headers, call: Call, expected: number) => {
    const res = await send(app, { ...call, headers: { ...headers, ...call.headers } });
    if (res.status !== expected) throw new Error(`seed ${call.method} ${call.path}: ${res.status} ${res.text}`);
    return JSON.parse(res.text);
  };
  const upload = (filename: string, contentType: string, body: string, extra: Headers = {}) => ({
    "X-Filename": filename, "Content-Length": String(body.length), "Content-Type": contentType, ...extra,
  });

  const workspace = (await as(owner, { method: "POST", path: "/api/v1/workspaces", body: { name: "W" } }, 201)).workspace.id as string;
  await as(other, { method: "POST", path: "/api/v1/workspaces", body: { name: "Other" } }, 201);
  const project = (await as(owner, { method: "POST", path: "/api/v1/projects", body: { name: "P", workspaceId: workspace } }, 201)).project.id as string;
  const archive = (await as(owner, {
    method: "POST", path: "/api/v1/assets", body: "PK\x03\x04",
    headers: upload("site.zip", "application/zip", "PK\x03\x04", { "X-Project-Id": project, "X-Skip-Extraction": "true" }),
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

  return {
    owner, other,
    apps: { api: app, site: siteApp(deps) as unknown as Hono<never>, gcs: app } satisfies Record<Surface, Hono<never>>,
    ids: { workspace, project, archive, file, version, job, host, bucket, credential, member: "member" },
  };
}

type World = Awaited<ReturnType<typeof world>>;
type Ids = World["ids"];

/**
 * The request each probed route is sent. `owner` is the status the owner gets
 * for it, 2xx when absent; null where no owner credential exists for that
 * surface in this suite (compat access tokens, delivery tokens on a site host).
 */
type Probe = { call: (ids: Ids) => Call; owner?: number | null };

const get = (path: (ids: Ids) => string): Probe => ({ call: (ids) => ({ method: "GET", path: path(ids) }) });
const req = (method: string, path: (ids: Ids) => string, body?: (ids: Ids) => unknown, headers?: (ids: Ids) => Headers): Probe => ({
  call: (ids) => ({ method, path: path(ids), body: body?.(ids), headers: headers?.(ids) }),
});

const PROBES: Record<Surface, Record<string, Probe>> = {
  api: {
    "GET /api/v1/me": get(() => "/api/v1/me"),
    "GET /api/v1/projects": get(() => "/api/v1/projects"),
    "POST /api/v1/workspaces": req("POST", () => "/api/v1/workspaces", () => ({ name: "Mine" })),
    "GET /api/v1/assets": get((i) => `/api/v1/assets?projectId=${i.project}`),
    "POST /api/v1/assets": req("POST", () => "/api/v1/assets", () => "bytes",
      (i) => ({ "X-Filename": "x.txt", "Content-Length": "5", "Content-Type": "text/plain", "X-Project-Id": i.project })),
    "POST /api/v1/assets/uploads": {
      ...req("POST", () => "/api/v1/assets/uploads", () => ({ filename: "x.txt", size: 5 }), (i) => ({ "X-Project-Id": i.project })),
      owner: 501,
    },
    "POST /api/v1/assets/uploads/:id/complete": { ...req("POST", () => "/api/v1/assets/uploads/missing/complete", () => ({})), owner: 404 },
    "GET /api/v1/assets/:id": get((i) => `/api/v1/assets/${i.file}`),
    "PATCH /api/v1/assets/:id": req("PATCH", (i) => `/api/v1/assets/${i.file}`, () => ({ description: "changed" })),
    "DELETE /api/v1/assets/:id": req("DELETE", (i) => `/api/v1/assets/${i.file}`),
    "POST /api/v1/assets/:id": req("POST", (i) => `/api/v1/assets/${i.file}`, () => "again",
      () => ({ "X-Filename": "data.txt", "Content-Length": "5", "Content-Type": "text/plain" })),
    "POST /api/v1/assets/:id/extract": req("POST", (i) => `/api/v1/assets/${i.archive}/extract`),
    "GET /api/v1/assets/:id/files": get((i) => `/api/v1/assets/${i.archive}/files`),
    "GET /api/v1/assets/:id/versions": get((i) => `/api/v1/assets/${i.file}/versions`),
    "GET /api/v1/assets/:id/versions/:versionId": get((i) => `/api/v1/assets/${i.file}/versions/${i.version}`),
    "PATCH /api/v1/assets/:id/versions/:versionId": req("PATCH", (i) => `/api/v1/assets/${i.file}/versions/${i.version}`, () => ({ userMeta: { k: "v" } })),
    "DELETE /api/v1/assets/:id/versions/:versionId": req("DELETE", (i) => `/api/v1/assets/${i.file}/versions/${i.version}`),
    "PUT /api/v1/assets/:id/active-version": req("PUT", (i) => `/api/v1/assets/${i.file}/active-version`, (i) => ({ versionId: i.version })),
    "POST /api/v1/assets/:id/signed-urls": req("POST", (i) => `/api/v1/assets/${i.file}/signed-urls`, () => ({})),
    "GET /api/v1/assets/:id/hosts": get((i) => `/api/v1/assets/${i.archive}/hosts`),
    "POST /api/v1/assets/:id/hosts": req("POST", (i) => `/api/v1/assets/${i.archive}/hosts`, () => ({ hostname: "second-name" })),
    "GET /api/v1/assets/:id/hosts/:hostname": get((i) => `/api/v1/assets/${i.archive}/hosts/${i.host}`),
    "PATCH /api/v1/assets/:id/hosts/:hostname": req("PATCH", (i) => `/api/v1/assets/${i.archive}/hosts/${i.host}`, () => ({ disabled: true })),
    "DELETE /api/v1/assets/:id/hosts/:hostname": req("DELETE", (i) => `/api/v1/assets/${i.archive}/hosts/${i.host}`),
    "POST /api/v1/assets/:id/hosts/:hostname/verify": {
      ...req("POST", (i) => `/api/v1/assets/${i.archive}/hosts/${i.host}/verify`), owner: 400,
    },
    "GET /api/v1/jobs": get((i) => `/api/v1/jobs?projectId=${i.project}`),
    "GET /api/v1/jobs/:id": get((i) => `/api/v1/jobs/${i.job}`),
    "POST /api/v1/jobs/:id/retry": req("POST", (i) => `/api/v1/jobs/${i.job}/retry`),
    "POST /api/v1/projects": req("POST", () => "/api/v1/projects", (i) => ({ name: "Q", workspaceId: i.workspace })),
    "GET /api/v1/projects/:id": get((i) => `/api/v1/projects/${i.project}`),
    "DELETE /api/v1/projects/:id": req("DELETE", (i) => `/api/v1/projects/${i.project}`),
    "GET /api/v1/projects/:id/hosts": get((i) => `/api/v1/projects/${i.project}/hosts`),
    "GET /api/v1/projects/:id/compat/buckets": get((i) => `/api/v1/projects/${i.project}/compat/buckets`),
    "POST /api/v1/projects/:id/compat/buckets": req("POST", (i) => `/api/v1/projects/${i.project}/compat/buckets`, () => ({ name: "second-bucket" })),
    "DELETE /api/v1/projects/:id/compat/buckets/:bucket": req("DELETE", (i) => `/api/v1/projects/${i.project}/compat/buckets/${i.bucket}`),
    "GET /api/v1/projects/:id/compat/credentials": get((i) => `/api/v1/projects/${i.project}/compat/credentials`),
    "POST /api/v1/projects/:id/compat/credentials": req("POST", (i) => `/api/v1/projects/${i.project}/compat/credentials`, (i) => ({ bucket: i.bucket, role: "viewer" })),
    "DELETE /api/v1/projects/:id/compat/credentials/:credentialId": req("DELETE", (i) => `/api/v1/projects/${i.project}/compat/credentials/${i.credential}`),
    "GET /api/v1/workspaces/:id": get((i) => `/api/v1/workspaces/${i.workspace}`),
    "DELETE /api/v1/workspaces/:id": { ...req("DELETE", (i) => `/api/v1/workspaces/${i.workspace}`), owner: 409 },
    "GET /api/v1/workspaces/:id/members": get((i) => `/api/v1/workspaces/${i.workspace}/members`),
    "POST /api/v1/workspaces/:id/members": req("POST", (i) => `/api/v1/workspaces/${i.workspace}/members`, () => ({ userId: "newcomer", role: "viewer" })),
    "PATCH /api/v1/workspaces/:id/members/:userId": req("PATCH", (i) => `/api/v1/workspaces/${i.workspace}/members/${i.member}`, () => ({ role: "editor" })),
    "DELETE /api/v1/workspaces/:id/members/:userId": req("DELETE", (i) => `/api/v1/workspaces/${i.workspace}/members/${i.member}`),
    "GET /files/:id": get((i) => `/files/${i.file}`),
    "GET /files/:id/": get((i) => `/files/${i.file}/`),
    "GET /files/:id/:path{.+}": get((i) => `/files/${i.file}/data.txt`),
  },
  site: {
    "GET /files/:id": { ...get((i) => `/files/${i.file}`), owner: null },
    "GET /files/:id/": { ...get((i) => `/files/${i.file}/`), owner: null },
    "GET /files/:id/:path{.+}": { ...get((i) => `/files/${i.file}/data.txt`), owner: null },
  },
  gcs: Object.fromEntries(Object.entries({
    "ALL /*": (i: Ids) => ({ method: "PATCH", path: `/storage/v1/b/${i.bucket}/o/data.txt` }),
    "DELETE /storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "DELETE", path: `/storage/v1/b/${i.bucket}/o/data.txt` }),
    "DELETE /upload/storage/v1/b/:bucket/o": (i: Ids) => ({ method: "DELETE", path: `/upload/storage/v1/b/${i.bucket}/o?upload_id=x` }),
    "GET /*": (i: Ids) => ({ method: "GET", path: `/${i.bucket}/data.txt` }),
    "GET /download/storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "GET", path: `/download/storage/v1/b/${i.bucket}/o/data.txt?alt=media` }),
    "GET /storage/v1/b/:bucket/o": (i: Ids) => ({ method: "GET", path: `/storage/v1/b/${i.bucket}/o` }),
    "GET /storage/v1/b/:bucket/o/:object": (i: Ids) => ({ method: "GET", path: `/storage/v1/b/${i.bucket}/o/data.txt` }),
    "POST /upload/storage/v1/b/:bucket/o": (i: Ids) => ({ method: "POST", path: `/upload/storage/v1/b/${i.bucket}/o?uploadType=media&name=x.txt`, body: "bytes" }),
    "PUT /*": (i: Ids) => ({ method: "PUT", path: `/${i.bucket}/x.txt`, body: "bytes" }),
    "PUT /upload/storage/v1/b/:bucket/o": (i: Ids) => ({ method: "PUT", path: `/upload/storage/v1/b/${i.bucket}/o?upload_id=x`, body: "bytes" }),
  }).map(([route, call]) => [route, { call: (i: Ids) => ({ ...call(i), host: GCS_HOST }), owner: null }])),
};

/**
 * Routes whose probe is known to fail, each until a date: the gap stays
 * visible, the suite stays green, and the entry fails once it expires or the
 * route is fixed.
 */
const KNOWN_GAPS: Record<string, { caller: "anonymous" | "other tenant"; until: string }> = {};

const PROBED: RouteClass[] = ["session", "asset-role", "project-role", "workspace-role", "compat-credential"];

function seededIds(ids: Ids): string[] {
  return [ids.workspace, ids.project, ids.archive, ids.file, ids.version];
}

describe("route policy probe", () => {
  const routes = (["api", "site", "gcs"] as const).flatMap((surface) =>
    Object.entries(policy[surface]).filter(([, cls]) => PROBED.includes(cls)).map(([route, cls]) => ({ surface, route, cls })));

  test.each(routes)("$surface $route ($cls)", async ({ surface, route, cls }) => {
    const probe = PROBES[surface][route];
    expect(probe, `add a probe for ${surface} ${route}`).toBeDefined();
    const w = await world();
    const app = w.apps[surface];
    const call = probe.call(w.ids);
    const observed = {
      anonymous: await send(app, call),
      "other tenant": await send(app, { ...call, headers: { ...w.other, ...call.headers } }),
    };

    const gap = KNOWN_GAPS[`${surface} ${route}`];
    for (const [caller, res] of Object.entries(observed)) {
      const reached = res.status >= 200 && res.status < 300;
      const weaker = cls === "session"
        ? reached && seededIds(w.ids).some((id) => res.text.includes(id))
        : reached;
      if (gap?.caller === caller) {
        expect(new Date().toISOString().slice(0, 10) <= gap.until, `known gap on ${route} expired ${gap.until}`).toBe(true);
        expect(weaker, `${route} no longer answers ${caller}; drop its KNOWN_GAPS entry`).toBe(true);
        continue;
      }
      expect(weaker, `${caller} got ${res.status} from ${route}: ${res.text.slice(0, 200)}`).toBe(false);
    }
    if (probe.owner === null) {
      expect(observed.anonymous.status, `${route} never reached its credential check`).toBe(401);
      return;
    }
    const owner = await send(app, { ...call, headers: { ...w.owner, ...call.headers } });
    if (probe.owner === undefined) {
      expect(owner.status, `owner control for ${route}: ${owner.text.slice(0, 200)}`).toBeGreaterThanOrEqual(200);
      expect(owner.status, `owner control for ${route}: ${owner.text.slice(0, 200)}`).toBeLessThan(300);
    } else {
      expect(owner.status, `owner control for ${route}: ${owner.text.slice(0, 200)}`).toBe(probe.owner);
    }
  });
});

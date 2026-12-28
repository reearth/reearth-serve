/**
 * The request log must never hold what a caller chose (ADR-022). Everything a
 * caller can choose here contains one word, and no line may contain that word
 * or anything else that is not a number or a word from a fixed list.
 */
import { readFileSync } from "node:fs";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { assertion, JWT_BEARER } from "../adapters/memory/gcs-fixture";
import { testKeyRing } from "../adapters/memory/key-ring";
import { S3_HOST, S3_REGION, signS3, type S3Request } from "../adapters/memory/s3-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS } from "../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../adapters/memory/storage";
import { resetJWKSCache } from "../core/auth/jwks";
import { MAX_BODY_BYTES } from "../core/body-limit";
import { issueAccessKey } from "../core/compat/access-key";
import { issueCredential } from "../core/compat/credential";
import type { BucketName } from "../core/compat/model";
import { SURFACES, WAITS, type Surface } from "../core/request-log/times";
import worker from "./cloudflare/index";
import { buildNodeRuntime } from "./node/deps";
import { createNodeHandler } from "./node/index";

vi.mock("../adapters/cloudflare/container", () => ({
  ArchiveExtractorContainer: class {}, ThumbnailContainer: class {}, CloudflareContainerLauncher: class {},
}));
// Loads wasm codecs that only the Workers bundler resolves.
vi.mock("../core/thumbnail/handler", () => ({ handleThumbnailQueue: async () => {} }));
vi.mock("virtual:react-router/server-build", () => ({}));
// Each binding below is the port itself.
vi.mock("../adapters/cloudflare/sql", () => ({ D1SqlClient: class { constructor(port: object) { return port; } } }));
vi.mock("../adapters/cloudflare/kv", () => ({ CloudflareKeyValue: class { constructor(port: object) { return port; } } }));
vi.mock("../adapters/cloudflare/storage", () => ({ R2FileStorage: class { constructor(port: object) { return port; } } }));

const MARK = "zqmark";
const ISSUER = "https://issuer.example.test/";
const HOSTS = {
  api: "serve.example.test", site: `${MARK}-site.sites.example.net`, objects: `${MARK}-bucket.objects.example.test`, gcs: "gcs.example.test", s3: S3_HOST,
};
const BUCKET = `${MARK}-bucket` as BucketName;
const SETTINGS = {
  BASE_URL: `https://${HOSTS.api}`, OIDC_ISSUER_URL: ISSUER, OIDC_AUDIENCE: "serve", SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net",
  COMPAT_GCS_HOST: HOSTS.gcs, COMPAT_OBJECTS_HOST: "objects.example.test", COMPAT_S3_HOST: S3_HOST, COMPAT_S3_REGION: S3_REGION,
  COMPAT_SECRET_KEYS: testKeyRing("a"), DELIVERY_TOKEN_KEYS: testKeyRing("b"), SIGNING_SECRET: "x".repeat(32), ASSET_TTL_SECONDS: "3600",
};
const RUNTIMES = ["node", "workers"] as const;
type Runtime = (typeof RUNTIMES)[number];

const wait = z.strictObject({ calls: z.int().nonnegative(), ms: z.int().nonnegative() });
const policy = JSON.parse(readFileSync(new URL("../core/route-policy.snapshot.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>;
/** A request that a middleware answered has the pattern of that middleware. */
const MIDDLEWARE = ["/*", "/files/*", "/api/v1/*", "/api/v1/projects/*", "/api/v1/workspaces/*", "/api/internal/*"];
const ROUTES = new Set(["none", ...MIDDLEWARE, ...Object.values(policy).flatMap((routes) => Object.keys(routes).map((route) => route.slice(route.indexOf(" ") + 1)))]);
const lineSchema = z.strictObject({
  event: z.literal("request"),
  surface: z.enum([...SURFACES, "none"]),
  route: z.string().refine((route) => ROUTES.has(route), "not a registered pattern"),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "other"]),
  status: z.enum(["1xx", "2xx", "3xx", "4xx", "5xx"]),
  ms: z.int().nonnegative(),
  ...Object.fromEntries(WAITS.map((kind) => [kind, wait])) as Record<(typeof WAITS)[number], typeof wait>,
  at: z.literal("SIN").optional(),
});
type Line = z.infer<typeof lineSchema>;

/** The mark in each form it could hide in. Base64 has three, by where the word starts. */
const FORMS = [
  MARK, Buffer.from(MARK).toString("hex"),
  ...[0, 1, 2].map((before) => Buffer.from("\0".repeat(before) + MARK).toString("base64").slice(Math.ceil(before * 8 / 6), Math.floor((before + MARK.length) * 8 / 6)).toLowerCase()),
];
function holdsMark(text: string): boolean {
  const plain = text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return [text, plain].some((form) => FORMS.some((mark) => form.toLowerCase().includes(mark)));
}

function faultsOf(line: string): string[] {
  const parsed = lineSchema.safeParse(JSON.parse(line));
  return [...(holdsMark(line) ? ["holds the mark"] : []), ...(parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`))];
}

interface Ask { method?: string; host: string; path: string; headers?: Record<string, string>; body?: string }
const CHOSEN = {
  "User-Agent": MARK, Referer: `https://${MARK}.example/${MARK}`, Origin: `https://${MARK}.example`, Cookie: `${MARK}=${MARK}`,
  "X-Forwarded-For": MARK, "CF-Connecting-IP": MARK, [`X-${MARK}`]: MARK,
};

const { privateKey, publicKey } = await generateKeyPair("RS256");
const tokenOf = (sub: string) => new SignJWT({ email: `${sub}@example.test` })
  .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISSUER).setAudience("serve").setSubject(sub).setExpirationTime("1h").sign(privateKey);

const written: string[] = [];
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function world(runtime: Runtime, settings: Record<string, string> = {}, requestLog: string | null = "true") {
  const env = { ...SETTINGS, ...settings };
  const sql = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
  const node = buildNodeRuntime({ ...env, REQUEST_LOG: (runtime === "node" && requestLog) || undefined }, sql);
  const { deps } = node;
  const handler = createNodeHandler(node);
  const bindings = { ...env, REQUEST_LOG: requestLog ?? undefined, DB: sql, KV: node.kv, STORAGE: deps.storage } as unknown as Env;
  const answer = async (request: Request): Promise<Response> => {
    if (runtime === "node") return handler(request);
    Object.defineProperty(request, "cf", { value: { colo: "SIN", city: MARK } });
    return await worker.fetch(request as unknown as Parameters<typeof worker.fetch>[0], bindings, ctx) as unknown as Response;
  };
  const send = async (request: Request) => {
    const from = written.length;
    const response = await answer(request);
    const body = await response.text();
    return { status: response.status, headers: response.headers, body, lines: written.slice(from) };
  };
  const ask = ({ method = "GET", host, path, headers, body }: Ask) => send(new Request(`https://${host}${path}`, {
    method, body, headers: { ...CHOSEN, ...(body !== undefined && { "Content-Length": String(body.length) }), ...headers, Host: host },
  }));

  const at = { createdAt: 1, updatedAt: 1 };
  const user = `${MARK}-user`;
  await deps.projects.save({ id: `${MARK}-project`, name: MARK, ownerId: user, ...at });
  await deps.projects.save({ id: `${MARK}-buckets`, name: MARK, ownerId: user, workspaceId: `${MARK}-workspace`, ...at });
  const asset = async (id: string, access: "public" | "restricted" = "public") => {
    await deps.metadata.save({
      id, projectId: `${MARK}-project`, filename: `${MARK}.txt`, contentType: "text/plain", size: 5, createdAt: 1, expiresAt: 0, type: "file", status: "ready",
    }, 3600);
    if (access === "restricted") await deps.metadata.setProtection(id, { access });
    await deps.storage.put(`assets/${id}/${MARK}.txt`, new Response("hello").body!, "text/plain", 5);
    return id;
  };
  const ids = { open: await asset(`${MARK}-open`), closed: await asset(`${MARK}-closed`, "restricted"), renewed: await asset(`${MARK}-renewed`), doomed: await asset(`${MARK}-doomed`) };
  await deps.siteHosts.insert({
    hostname: HOSTS.site, assetId: ids.open, projectId: `${MARK}-project`, kind: "subdomain", verifiedAt: null, verificationToken: null,
    certificateStatus: null, disabledAt: null, previews: false, releasedAt: null, createdAt: 1, createdBy: null,
  });
  await deps.compat.insertBucket({ name: BUCKET, projectId: `${MARK}-buckets`, mount: null, createdAt: 1, defaultObjectAccess: "public", upstream: null });
  const issued = await issueAccessKey({ projectId: `${MARK}-buckets`, bucket: BUCKET, role: "editor", label: MARK, createdBy: user, now: Date.now() }, deps.compatS3!.secrets);
  await deps.compat.accessKeys.insert(issued.key);
  const s3 = async (method: string, path: string, opts: S3Request = {}) => {
    const request = await signS3({ accessKeyId: issued.key.id, secretAccessKey: issued.secretAccessKey }, method, path, opts);
    for (const [name, value] of Object.entries({ ...CHOSEN, Host: S3_HOST })) request.headers.set(name, value);
    return send(request);
  };
  const { credential, keyFile } = await issueCredential({
    projectId: `${MARK}-buckets`, bucket: BUCKET, role: "editor", label: MARK, createdBy: user, apiOrigin: `https://${HOSTS.gcs}`, now: Date.now(),
  });
  await deps.compat.insertCredential(credential);
  return { sql, ids, ask, s3, keyFile, user: { Authorization: `Bearer ${await tokenOf(user)}` } };
}
type World = Awaited<ReturnType<typeof world>>;
type Reply = Awaited<ReturnType<World["ask"]>>;

let keys: object;
let lost: string | null = null;
beforeAll(async () => {
  keys = { keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}keys` });
    if (url === `${ISSUER}keys`) return Response.json(keys);
    lost = url;
    throw new Error(`${MARK} did not answer`);
  });
  vi.spyOn(console, "log").mockImplementation((line: unknown) => { written.push(String(line)); });
  for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const JSON_BODY = { "Content-Type": "application/json" };
const RANGE = { Range: "bytes=1-2" };

interface Case { name: string; status: number; surface?: Surface | "none"; route: string; send: () => Promise<Reply> }

/** Every type of request, in an order that lets the later ones find what the earlier ones stored. */
async function casesOf(w: World, runtime: Runtime): Promise<Record<Surface, Case[]>> {
  const { ask, s3, ids, user } = w;
  const to = (host: string) => (path: string, more: Partial<Ask> = {}) => () => ask({ host, path, ...more });
  const [api, site, objects, gcs] = [to(HOSTS.api), to(HOSTS.site), to(HOSTS.objects), to(HOSTS.gcs)];
  const etagOf = async (reply: Promise<Reply>) => ({ "If-None-Match": (await reply).headers.get("ETag")! });
  const file = `/files/${ids.open}/${MARK}.txt`;
  const query = `?${MARK}=${MARK}#${MARK}`;
  const FILE = "/files/:id/:path{.+}";

  const upload = (path: string, headers = {}) => api(path, { method: "POST", body: MARK, headers: { ...user, "X-Filename": `${MARK}.txt`, "Content-Type": "text/plain", "X-Project-Id": `${MARK}-project`, ...headers } });
  await s3("PUT", `/${BUCKET}/${MARK}/${MARK}-a.txt`, { body: MARK });
  const form = new URLSearchParams({ grant_type: JWT_BEARER, assertion: await assertion(w.keyFile) }).toString();
  const exchange = gcs("/token", { method: "POST", body: form, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  const bearer = { Authorization: `Bearer ${(JSON.parse((await exchange()).body) as { access_token: string }).access_token}` };
  const OBJECT = `/storage/v1/b/${BUCKET}/o/${MARK}%2F${MARK}-a.txt`;
  const failing = (send: () => Promise<Reply>) => async () => {
    const spies = (["execute", "batch"] as const).map((name) => vi.spyOn(w.sql, name).mockRejectedValue(new Error(`${MARK} is not a table`)));
    try { return await send(); } finally { spies.forEach((spy) => spy.mockRestore()); }
  };

  return {
    api: [
      { name: "health", status: 200, route: "/api/v1/health", send: api(`/api/v1/health${query}`) },
      { name: "an asset", status: 200, route: "/api/v1/assets/:id", send: api(`/api/v1/assets/${ids.open}${query}`, { headers: user }) },
      { name: "a list", status: 200, route: "/api/v1/assets", send: api(`/api/v1/assets?projectId=${MARK}-project`, { headers: user }) },
      { name: "an upload", status: 201, route: "/api/v1/assets", send: upload("/api/v1/assets") },
      { name: "a new version", status: 201, route: "/api/v1/assets/:id", send: upload(`/api/v1/assets/${ids.renewed}`) },
      { name: "a delete", status: 204, route: "/api/v1/assets/:id", send: api(`/api/v1/assets/${ids.doomed}`, { method: "DELETE", headers: user }) },
      { name: "a workspace", status: 201, route: "/api/v1/workspaces", send: api("/api/v1/workspaces", { method: "POST", body: JSON.stringify({ name: MARK }), headers: { ...user, ...JSON_BODY } }) },
      { name: "a file", status: 200, route: FILE, send: api(`${file}${query}`) },
      { name: "a part of a file", status: 206, route: FILE, send: api(file, { headers: RANGE }) },
      { name: "a file that did not change", status: 304, route: FILE, send: api(file, { headers: await etagOf(api(file)()) }) },
      { name: "a body that is not JSON", status: 400, route: "/api/v1/assets/:id", send: api(`/api/v1/assets/${ids.open}`, { method: "PATCH", body: `{${MARK}`, headers: { ...user, ...JSON_BODY } }) },
      { name: "a bad token", status: 401, route: "/*", send: api(`/api/v1/assets/${ids.open}`, { headers: { Authorization: `Bearer ${MARK}.${MARK}.${MARK}` } }) },
      { name: "a restricted file", status: 401, route: FILE, send: api(`/files/${ids.closed}/${MARK}.txt?serve_token=${MARK}`) },
      { name: "no such file", status: 404, route: FILE, send: api(`/files/${MARK}/${MARK}`) },
      { name: "no such route", status: 404, route: "/api/v1/*", send: api(`/api/v1/${MARK}/${MARK}`, { headers: user }) },
      { name: "a made-up method", status: 405, route: "/api/v1/*", send: api(`/api/v1/assets/${ids.open}`, { method: MARK.toUpperCase(), headers: user }) },
      {
        name: "a body that is too large", status: 413,
        // Node refuses it before the app.
        ...(runtime === "node" ? { surface: "none", route: "none" } : { route: "/api/v1/*" }),
        send: api("/api/v1/workspaces", { method: "POST", body: MARK.repeat(MAX_BODY_BYTES / MARK.length + 1), headers: { ...user, ...JSON_BODY } }),
      },
      { name: "an unknown host", status: 404, route: "/*", send: to(`${MARK}.example`)(`/${MARK}`) },
      { name: "a database that fails", status: 500, route: "/api/v1/assets/:id", send: failing(api(`/api/v1/assets/${ids.open}`, { headers: user })) },
    ],
    site: [
      { name: "a page", status: 200, route: FILE, send: site(`/${MARK}.txt${query}`) },
      { name: "a part of a page", status: 206, route: FILE, send: site(`/${MARK}.txt`, { headers: RANGE }) },
      { name: "a page that did not change", status: 304, route: FILE, send: site(`/${MARK}.txt`, { headers: await etagOf(site(`/${MARK}.txt`)()) }) },
      { name: "a method that a site has not", status: 404, route: "/files/*", send: site(`/${MARK}.txt`, { method: "DELETE" }) },
    ],
    objects: [
      { name: "an object", status: 200, route: "/files/:id", send: objects(`/${MARK}/${MARK}-a.txt${query}`) },
      { name: "a part of an object", status: 206, route: "/files/:id", send: objects(`/${MARK}/${MARK}-a.txt`, { headers: RANGE }) },
      { name: "no such object", status: 404, route: "/files/:id", send: objects(`/${MARK}/none`) },
    ],
    gcs: [
      { name: "a token", status: 200, route: "/token", send: exchange },
      { name: "an object's description", status: 200, route: "/storage/v1/b/:bucket/o/:object", send: gcs(OBJECT, { headers: bearer }) },
      { name: "an object", status: 200, route: "/*", send: gcs(`/${BUCKET}/${MARK}/${MARK}-a.txt`, { headers: bearer }) },
      { name: "a list", status: 200, route: "/storage/v1/b/:bucket/o", send: gcs(`/storage/v1/b/${BUCKET}/o?prefix=${MARK}`, { headers: bearer }) },
      { name: "an upload", status: 200, route: "/upload/storage/v1/b/:bucket/o", send: gcs(`/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${MARK}`, { method: "POST", body: MARK, headers: bearer }) },
      { name: "a delete", status: 204, route: "/storage/v1/b/:bucket/o/:object", send: gcs(`/storage/v1/b/${BUCKET}/o/${MARK}`, { method: "DELETE", headers: bearer }) },
      { name: "a bad token", status: 401, route: "/*", send: gcs(OBJECT, { headers: { Authorization: `Bearer ${MARK}` } }) },
      { name: "no such object", status: 404, route: "/storage/v1/b/:bucket/o/:object", send: gcs(`/storage/v1/b/${BUCKET}/o/${MARK}-none`, { headers: bearer }) },
    ],
    s3: [
      { name: "an upload", status: 200, route: "/*", send: () => s3("PUT", `/${BUCKET}/${MARK}/${MARK}-b.txt`, { body: MARK }) },
      { name: "an object", status: 200, route: "/*", send: () => s3("GET", `/${BUCKET}/${MARK}/${MARK}-b.txt`) },
      { name: "a part of an object", status: 206, route: "/*", send: () => s3("GET", `/${BUCKET}/${MARK}/${MARK}-b.txt`, { headers: RANGE }) },
      { name: "no such object", status: 404, route: "/*", send: () => s3("GET", `/${BUCKET}/${MARK}/none`) },
      { name: "a delete", status: 204, route: "/*", send: () => s3("DELETE", `/${BUCKET}/${MARK}/${MARK}-b.txt`) },
      { name: "a database that fails", status: 500, route: "/*", send: failing(() => s3("GET", `/${BUCKET}/${MARK}/${MARK}-a.txt`)) },
      { name: "no signature", status: 403, route: "/*", send: to(HOSTS.s3)(`/${BUCKET}/${MARK}`) },
    ],
  };
}

describe.each(RUNTIMES)("one line for each request on %s", (runtime) => {
  let w: World;
  let cases: Record<Surface, Case[]>;
  beforeAll(async () => {
    resetJWKSCache();
    w = await world(runtime);
    cases = await casesOf(w, runtime);
  });

  test.each(SURFACES)("%s", async (surface) => {
    for (const c of cases[surface]) {
      const { status, lines } = await c.send();
      expect.soft(status, c.name).toBe(c.status);
      expect.soft(lines, c.name).toHaveLength(1);
      expect.soft(faultsOf(lines[0]), `${c.name}: ${lines[0]}`).toEqual([]);
      expect.soft(JSON.parse(lines[0]), c.name).toMatchObject({
        surface: c.surface ?? surface, route: c.route, status: `${String(c.status)[0]}xx`, ...(runtime === "workers" && { at: "SIN" }),
      });
    }
  });

  test("a store that fails", async () => {
    const get = vi.spyOn(MemoryFileStorage.prototype, "get").mockRejectedValue(new Error(`${MARK} is not a key`));
    const { status, lines } = await w.ask({ host: HOSTS.site, path: `/${MARK}.txt` });
    get.mockRestore();
    expect(status).toBe(500);
    expect(lines.map(faultsOf)).toEqual([[]]);
    expect(JSON.parse(lines[0])).toMatchObject({ surface: "site", status: "5xx", store: { calls: 1 } });
  });

  test("a directory that does not answer", async () => {
    const down = await world(runtime, { EXTERNAL_DIRECTORY_URL: "https://directory.example.test" });
    lost = null;
    const { status, lines } = await down.ask({ host: HOSTS.api, path: `/api/v1/assets/${down.ids.open}`, headers: down.user });
    expect([status, lost]).toEqual([503, expect.stringContaining("https://directory.example.test/")]);
    const requests = lines.filter((line) => line.includes('"event":"request"'));
    expect(requests.map(faultsOf)).toEqual([[]]);
    expect(JSON.parse(requests[0])).toMatchObject({ surface: "api", route: "/*", status: "5xx" });
  });

  test("the marks were there to be found", async () => {
    const rows = await w.sql.execute("SELECT id, filename, project_id FROM assets");
    expect(rows.rows.every((row) => holdsMark(String(row.project_id)) && holdsMark(String(row.filename)))).toBe(true);
    expect((await w.ask({ host: HOSTS.api, path: `/api/v1/assets/${w.ids.open}`, headers: w.user })).body).toContain(MARK);
  });

  test("requests at the same time keep their calls apart", async () => {
    const asks = {
      health: () => w.ask({ host: HOSTS.api, path: "/api/v1/health" }),
      asset: () => w.ask({ host: HOSTS.api, path: `/api/v1/assets/${w.ids.open}`, headers: w.user }),
      file: () => w.ask({ host: HOSTS.site, path: `/${MARK}.txt` }),
    };
    const callsOf = (line: string) => { const l = JSON.parse(line) as Line; return `${l.route} ${WAITS.map((kind) => `${kind} ${l[kind].calls}`).join(", ")}`; };
    const alone: string[] = [];
    for (const send of Object.values(asks)) alone.push(callsOf((await send()).lines[0]));
    expect(new Set(alone.map((line) => line.replace(/^\S+/, ""))).size).toBe(3);
    const from = written.length;
    await Promise.all(Array.from({ length: 5 }, () => Object.values(asks).map((send) => send())).flat());
    expect(written.slice(from).map(callsOf).sort()).toEqual(Array.from({ length: 5 }, () => alone).flat().sort());
  });

  test("without the setting there is no line, and with another value no answer", async () => {
    const off = await world(runtime, {}, null);
    expect((await off.ask({ host: HOSTS.api, path: "/api/v1/health" })).lines).toEqual([]);
    if (runtime === "node") return expect(world(runtime, {}, "yes")).rejects.toThrow("REQUEST_LOG");
    expect(await (await world(runtime, {}, "yes")).ask({ host: HOSTS.api, path: "/api/v1/health" })).toMatchObject({ status: 500, lines: [] });
  });
});

describe("the check finds a line that says too much", () => {
  const good = {
    event: "request", surface: "api", route: "/api/v1/assets/:id", method: "GET", status: "2xx", ms: 3,
    db: { calls: 1, ms: 1 }, store: { calls: 0, ms: 0 }, kv: { calls: 0, ms: 0 }, queue: { calls: 0, ms: 0 },
  };
  test("and accepts one that does not", () => expect(faultsOf(JSON.stringify(good))).toEqual([]));

  test.each<[string, object]>([
    ["the path as the route", { route: "/api/v1/assets/a1" }],
    ["the method as it was sent", { method: "PROPFIND" }],
    ["the text of an error", { error: "no such table" }],
    ["the host as the surface", { surface: "serve.example.test" }],
    ["a place that is not a code", { at: "Singapore" }],
    ["a time that is text", { ms: "3" }],
    ["the mark in capitals", { route: "/ZQMARK" }],
    ["the mark in percent form", { route: "/%7A%71mark" }],
    ["the mark in hexadecimal", { route: Buffer.from(`a${MARK}`).toString("hex") }],
    ...["", "a", "ab"].map((before): [string, object] => [`the mark in Base64 after ${before.length} bytes`, { route: Buffer.from(`${before}${MARK}`).toString("base64") }]),
  ])("%s", (name, change) => {
    const faults = faultsOf(JSON.stringify({ ...good, ...change }));
    expect(faults).not.toEqual([]);
    expect(faults.includes("holds the mark")).toBe(name.startsWith("the mark"));
  });
});

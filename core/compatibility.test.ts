import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { ASSET_ID, SINGLE_FILE_ID, fixture } from "../adapters/memory/fixture";
import { assertion, JWT_BEARER } from "../adapters/memory/gcs-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS } from "../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../adapters/memory/storage";
import { WebCryptoDeliveryTokenCodec } from "../adapters/webcrypto/delivery-token";
import { WebCryptoWebhookSecretBox } from "../adapters/webcrypto/webhook-secrets";
import { savedSessionHeaders } from "../cli/session.testing";
import { cases, retired, retiredLines } from "../e2e/compatibility-cases";
import { buildNodeRuntime } from "../runtime/node/deps";
import { parseDeliveryTokenKeys } from "./access/token";
import { createApp } from "./app";
import { createArchiveCache, openArchive } from "./archive";
import { holderOf, parseServiceClients } from "./auth/service-clients";
import { BearerCredential } from "./auth/types";
import { issueCredential } from "./compat/credential";
import { readTable } from "./compat/entry-table-format";
import type { BucketName } from "./compat/model";
import { parseWebhookSecretKeys } from "./webhook/keys";
import { signatureHeaders } from "./webhook/secret";

const counts = {
  file: 4, site: 7, cookie: 2, delivery: 4, password: 2, webhook: 1, service: 2,
  cursor: 6, event: 3, index: 1, table: 1, keyFile: 1, assertion: 1, bearer: 2,
  signedUrl: 1, object: 2, resumable: 1, gcsPage: 3, s3Page: 3, accessKey: 1, presigned: 1, multipart: 1,
  cliSession: 1, session: 1, upload: 1,
};

test("a retirement names one earlier case", () => {
  const row = { kind: "file" };
  const retire = (line: number) => ({ kind: "retired", input: { line }, expected: "withdrawn" });
  expect(retiredLines([row, row, retire(2)])).toEqual(new Set([2]));
  expect(() => retiredLines([row, retire(3)])).toThrow();
  expect(() => retiredLines([row, retire(1), retire(2)])).toThrow();
});

test("every saved format has the expected number of cases", () => {
  for (const [kind, count] of Object.entries(counts)) expect(cases.filter(c => c.kind === kind).length, kind).toBe(count);
});

const db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
const { deps, kv } = buildNodeRuntime({
  BASE_URL: "https://api.example.test",
  WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "current", keys: { current: randomBytes(32).toString("base64") } }),
}, db);
const api = createApp({
  ...deps,
  tenancy: { enter: () => deps.tenancy.enter({ kind: "user", sub: "u", credential: new BearerCredential("local") }) },
});

beforeAll(async () => {
  vi.setSystemTime(1800000000000);
  for (const sql of [
    "workspaces(id,name,created_at,updated_at) VALUES ('ws','WS',1,1)",
    "members(workspace_id,user_id,role,created_at,updated_at) VALUES ('ws','u','owner',1,1),('ws','v','viewer',2,2)",
    "projects(id,name,owner_id,created_at,updated_at) VALUES ('p','P','u',3,3),('a','A','u',1,1),('b','B','u',2,2)",
    "webhook_endpoints(id,project_id,url,events,secret,created_at,updated_at) VALUES ('w','p','https://example.test','[]','unused',1,1)",
    "assets(id,filename,content_type,size,created_at,expires_at,project_id) SELECT id,'f','text/plain',1,n,0,'p' FROM data",
    "asset_versions(id,asset_id,version,filename,content_type,size,created_at) SELECT id,'a',n,'f','text/plain',1,n FROM data",
    "jobs(id,asset_id,type,status,created_at,updated_at,project_id) SELECT id,'a','extract','completed',n,n,'p' FROM data",
    "webhook_deliveries(id,endpoint_id,project_id,event_id,event_type,kind,state,next_attempt_at,created_at,updated_at) SELECT id,'w','p',id,'asset.created','test','pending',n,n,n FROM data",
    "events(seq,id,type,schema_version,project_id,timestamp,actor_type,data) SELECT n,'e'||n,'asset.created',1,'p',1800000000000,'system','{}' FROM data",
  ]) await db.execute(`WITH data(id,n) AS (VALUES ('a',1),('b',2),('c',3)) INSERT INTO ${sql}`);
});
afterAll(() => vi.useRealTimers());

const gcs = "storage.example.test";
const s3 = "s3.example.test";
const setupKey = issueCredential({
  projectId: "p1", bucket: "media" as BucketName, role: "editor", label: null, createdBy: "u1", apiOrigin: `https://${gcs}`, now: 0,
});

const storage = async (index: number) => {
  const { kind, input } = cases[index];
  const { credential, secret, grant } = ["bearer", "signedUrl", "resumable"].includes(kind)
    ? cases.find(c => c.kind === "assertion").input : input;
  const { key, box } = ["presigned", "s3Page", "multipart"].includes(kind)
    ? cases.find(c => c.kind === "accessKey").input : input;
  const { deps } = buildNodeRuntime({
    BASE_URL: "https://api.example.test",
    SIGNING_SECRET: kind === "bearer" && input.scoped ? secret : randomBytes(32).toString("base64"),
    COMPAT_GCS_HOST: gcs, COMPAT_OBJECTS_HOST: "objects.example.test",
    ...(key && { COMPAT_S3_HOST: s3, COMPAT_S3_REGION: "eu-test-1", COMPAT_SECRET_KEYS: JSON.stringify(box) }),
  });
  await deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  await deps.compat.insertBucket({ name: "media" as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  if (credential) await deps.compat.insertCredential(credential);
  if (key) {
    await deps.compat.accessKeys.insert({ ...key, secret: { ...key.secret, bytes: Buffer.from(key.secret.bytes, "base64") } });
  }
  const app = createApp(deps);
  const request = (host: string, path: string, init: RequestInit = {}) =>
    app.request(`https://${host}${path}`, { ...init, headers: { Host: host, ...init.headers } });
  const exchange = (grant: string) => request(gcs, "/token", {
    method: "POST", body: new URLSearchParams({ grant_type: JWT_BEARER, assertion: grant }),
  });
  const setup = await setupKey;
  await deps.compat.insertCredential(setup.credential);
  // Only the credential that began a resumable upload can check its status.
  const token = await exchange(kind === "resumable" ? grant : await assertion(setup.keyFile));
  expect(token.status).toBe(200);
  const Authorization = "Bearer " + (await token.json() as { access_token: string }).access_token;
  for (const name of ["a/b", "z"]) {
    const put = await request(gcs, "/media/" + name, {
      method: "PUT", headers: { Authorization, "Content-Length": "6", "x-goog-acl": "public-read" }, body: "object",
    });
    expect(put.status).toBe(200);
  }
  return { request, exchange, Authorization, store: deps.compat };
};

for (const [i, { kind, input, expected }] of cases.entries()) {
  if (kind === "retired") continue;
  if (!Object.hasOwn(counts, kind)) throw new Error(`Unknown compatibility case on line ${i + 1}`);
  test.skipIf(retired.has(i + 1))(`${kind} on line ${i + 1}`, async () => {
    const { host, path, row, headers } = input;
    switch (kind) {
      case "cliSession":
        expect(await savedSessionHeaders(input)).toEqual(expected);
        break;
      case "session": {
        await kv.put(input.key, input.value);
        await deps.metadata.save({
          id: "owned", filename: "x", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0, sessionId: expected,
        }, 0);
        const anonymous = createApp(deps);
        expect(await (await anonymous.request("/api/v1/assets")).json()).toMatchObject({ assets: [] });
        const res = await anonymous.request("/api/v1/assets", { headers });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ assets: [{ id: "owned" }] });
        break;
      }
      case "upload":
        await kv.put(input.key, input.value);
        expect(await deps.uploadSessions.find(input.id)).toMatchObject(expected);
        break;
      case "file": case "site": case "password": case "delivery": case "cookie": {
        const { app, metadata, siteHosts, storage, geojson } = await fixture({
          siteHostSuffix: ".sites.example.org", signingSecret: input.secret,
          deliveryTokens: input.delivery && new WebCryptoDeliveryTokenCodec(parseDeliveryTokenKeys(JSON.stringify(input.delivery))),
        });
        if (input.filename) {
          const file = metadata.assets.get(SINGLE_FILE_ID)!;
          metadata.assets.set(file.id, { ...file, filename: input.filename });
          await storage.put(`assets/${file.id}/${input.filename}`, new Response(geojson).body!, file.contentType, file.size);
        }
        const hostname = "map.sites.example.org";
        siteHosts.hosts.set(hostname, {
          hostname, assetId: ASSET_ID, projectId: "p1", kind: "subdomain", previews: true,
          createdAt: 1, createdBy: null, disabledAt: null, verifiedAt: null, releasedAt: null,
          verificationToken: null, certificateStatus: null,
        });
        const auth = new Headers();
        if (kind === "delivery") await metadata.setProtection(input.archive ? ASSET_ID : SINGLE_FILE_ID, { access: "restricted" });
        if (kind === "password" || kind === "cookie") {
          const password = row ?? cases.find(c => c.kind === "password")!.input.row;
          await metadata.setProtection(host ? ASSET_ID : SINGLE_FILE_ID, { access: "password", ...password });
          if (input.cookie) auth.set("Cookie", input.cookie);
          else auth.set("Authorization", "Basic " + btoa("viewer:" + input.password));
        }
        if (host) auth.set("Host", host);
        const res = await app.request(host ? `https://${host}${path}` : path, { headers: auth });
        expect(res.status).toBe(expected.status ?? 200);
        if (res.ok) expect(await res.text()).toBe(expected.body ?? expected);
        break;
      }
      case "cursor": case "event": {
        const res = await api.request(path);
        expect(res.status).toBe(200);
        const body = await res.json() as Record<string, { id?: string; userId?: string }[]>;
        expect(body[input.field ?? "events"].map(r => r.id ?? r.userId)).toEqual(expected);
        break;
      }
      case "webhook": {
        const box = new WebCryptoWebhookSecretBox(parseWebhookSecretKeys(JSON.stringify(input.hook)));
        const secret = await box.open(input.sealed, input.owner);
        expect(secret !== null).toBe(true);
        expect(await signatureHeaders(input.message, [secret!])).toEqual(expected);
        break;
      }
      case "service": {
        const clients = parseServiceClients({ SERVICE_CLIENTS: JSON.stringify(input.clients), OIDC_ISSUER_URL: "https://issuer.example.test", OIDC_AUDIENCE: "api" });
        expect(holderOf(input.claims, clients)).toEqual(expected);
        break;
      }
      case "index": {
        const bytes = Buffer.from(input.bytes, "base64");
        const storage = new MemoryFileStorage();
        await storage.put("container.v1", new Response(bytes).body!, "application/octet-stream", bytes.length);
        // Only the original's metadata is available. A directory scan cannot substitute for reading the index.
        const source = { key: "a.zip", filename: "a.zip", index: "container.v1", size: input.sourceSize };
        const head = storage.head.bind(storage);
        storage.head = async key => key === source.key ? { size: source.size, etag: input.sourceEtag } : head(key);
        const opened = await openArchive({ storage, archives: createArchiveCache() }, source);
        if (!opened.ok) throw Error(opened.reason);
        const { entries } = await opened.reader.list({});
        expect(entries).toMatchObject([expected]);
        break;
      }
      case "table": {
        const view = readTable(Buffer.from(input.bytes, "base64"), input.identity);
        expect(await view?.find(expected.path)).toEqual(expected);
        break;
      }
      case "keyFile": {
        const { keyFile: file } = await issueCredential(input);
        expect(Object.keys(file).sort()).toEqual(expected.fields);
        expect(file.private_key_id).toMatch(new RegExp(expected.private_key_id));
        expect(file.client_email).toBe(file.private_key_id + expected.client_email);
        expect(file.type).toBe(expected.type);
        expect(file.token_uri).toBe(expected.token_uri);
        expect(Reflect.get(file, "auth_uri") ?? null).toBe(expected.auth_uri);
        break;
      }
      case "assertion": {
        const { request, exchange } = await storage(i);
        const res = await exchange(input.grant);
        expect(res.status).toBe(200);
        const body = await res.json() as { access_token: string; token_type: string; expires_in: number };
        expect(Boolean(body.access_token)).toBe(true);
        expect({ token_type: body.token_type, expires_in: body.expires_in }).toEqual(expected);
        const read = await request(gcs, "/media/z", { headers: { Authorization: "Bearer " + body.access_token } });
        expect(read.status).toBe(200);
        const changed = input.grant.replace(/\.([^.])([^.]+)$/, (_: string, first: string, rest: string) =>
          "." + (first === "A" ? "B" : "A") + rest);
        const refused = await exchange(changed);
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ error: "invalid_grant" });
        break;
      }
      case "bearer": case "signedUrl": case "object": case "resumable": case "gcsPage":
      case "accessKey": case "presigned": case "s3Page": case "multipart": {
        const { request, Authorization, store } = await storage(i);
        if (row) expect(await store.createUpload(row, Date.now())).toBe(true);
        if (kind === "resumable") {
          const res = await request(gcs, path, { method: "PUT", headers: { Authorization, "Content-Range": "bytes */*", "Content-Length": "0" } });
          expect(res.status).toBe(expected);
          break;
        }
        const auth = input.auth ? { Authorization: "Bearer " + input.auth } : kind === "gcsPage" ? { Authorization } : headers;
        const res = await request(host ?? (headers ? s3 : gcs), path, { headers: auth });
        expect(res.status).toBe(200);
        const text = await res.text();
        if (kind === "gcsPage") expect(JSON.parse(text).items.map((item: { name: string }) => item.name)).toEqual(expected);
        else if (kind === "s3Page") expect([...text.matchAll(/<Key>(.*?)<\/Key>/g)].map(m => m[1])).toEqual(expected);
        else if (kind === "multipart") expect(text).toContain(`<UploadId>${expected}</UploadId>`);
        else expect(text).toBe(expected);
        break;
      }
      default: throw Error("Missing compatibility reader");
    }
  });
}

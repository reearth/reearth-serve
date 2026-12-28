import { afterEach, describe, expect, test, vi } from "vitest";
import type { HttpBindings } from "@hono/node-server";
import { BearerCredential } from "../../core/auth/types";
import { hashPassword } from "../../core/access/password";
import { RATE_LIMIT_PER_IP } from "../../core/access/ratelimit";
import { SignJWT, importPKCS8 } from "jose";
import { issueCredential } from "../../core/compat/credential";
import type { BucketName } from "../../core/compat/model";
import { buildNodeRuntime } from "./deps";
import { loadConfig } from "./config";
import { createNodeHandler, describeFileStorage } from "./index";

const ASSET_ID = "3f9a1c2b4d5e6f70";
const SOCKET = "192.0.2.10";

async function protectedHandler(env: Record<string, string> = {}) {
  const runtime = buildNodeRuntime({ SIGNING_SECRET: "node-test-signing-secret-of-32-characters", ...env });
  await runtime.deps.metadata.save({
    id: ASSET_ID, filename: "site.zip", contentType: "application/zip", size: 3,
    createdAt: 0, expiresAt: 0, type: "archive", status: "ready",
  }, 3600);
  const { hash, salt } = await hashPassword("right-password", { iterations: 1000 });
  await runtime.deps.metadata.setProtection(ASSET_ID, { access: "password", hash, salt });
  return createNodeHandler(runtime);
}

/** One wrong Basic attempt from the socket, claiming a different client each time. */
function wrongAttempt(
  handler: Awaited<ReturnType<typeof protectedHandler>>,
  i: number,
  headers: Record<string, string> = {},
) {
  const request = new Request(`http://localhost:8788/files/${ASSET_ID}`, {
    headers: {
      Authorization: `Basic ${btoa(":wrong-password")}`,
      "CF-Connecting-IP": `198.51.100.${i}`,
      "X-Forwarded-For": `203.0.113.${i}`,
      ...headers,
    },
  });
  const env = { incoming: { socket: { remoteAddress: SOCKET } } } as unknown as HttpBindings;
  return handler(request, env);
}

describe("the Node runtime's client IP (ADR-013 B7)", () => {
  afterEach(() => vi.restoreAllMocks());

  test("a forged CF-Connecting-IP or X-Forwarded-For does not buy a fresh rate-limit bucket", async () => {
    const handler = await protectedHandler();
    for (let i = 0; i < RATE_LIMIT_PER_IP; i++) {
      expect((await wrongAttempt(handler, i)).status).toBe(401);
    }
    expect((await wrongAttempt(handler, RATE_LIMIT_PER_IP)).status).toBe(429);
  });

  test("reads no more than 2 MiB of a body that is not a file", async () => {
    const handler = createNodeHandler(buildNodeRuntime({ BASE_URL: "https://serve.example.com" }));
    const send = async (path: string, headers = {}) => {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({ pull: (to) => (++sent > 100 ? to.close() : to.enqueue(new Uint8Array(1024 * 1024))) });
      const request = new Request(`https://serve.example.com${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body, duplex: "half" } as RequestInit);
      return { status: (await handler(request)).status, sent };
    };
    for (const path of ["/api/v1/projects", "/api/v1/workspaces", "/api/v1/assets/uploads", "/api/v1/assets/%75ploads", "/api/v1/assets/uploads/u1/complete", "/api/internal/jobs/j1/status"]) {
      const { status, sent } = await send(path);
      expect(status, path).toBe(413);
      expect(sent, path).toBeLessThan(6);
    }
    expect((await send("/api/v1/projects", { "Content-Length": String(3 * 1024 * 1024) })).status).toBe(413);
    expect((await send("/api/v1/assets", { "Content-Length": String(100 * 1024 * 1024), "X-Filename": "a.bin" })).status).not.toBe(413);
  });

  test("with TRUSTED_PROXY_HOPS, only what the proxies appended counts", async () => {
    const handler = await protectedHandler({ TRUSTED_PROXY_HOPS: "2" });
    const attempt = (forged: number, client: string) =>
      wrongAttempt(handler, forged, { "X-Forwarded-For": `203.0.113.${forged}, ${client}, 10.0.0.1` });
    for (let i = 0; i < RATE_LIMIT_PER_IP; i++) expect((await attempt(i, "198.51.100.1")).status).toBe(401);
    expect((await attempt(99, "198.51.100.1")).status).toBe(429);
    expect((await attempt(99, "198.51.100.2")).status).toBe(401);
  });

  test.each([{ TRUSTED_PROXY_HOPS: "-1" }, { TRUSTED_PROXY_HOPS: "true" }, { TRUSTED_PROXY_HOPS: "1", TRUST_PROXY: "true" }])("%o is refused", (env) => {
    expect(() => buildNodeRuntime(env)).toThrow("TRUSTED_PROXY_HOPS");
  });

  describe("with TRUST_PROXY=true", () => {
    test("the first entry of X-Forwarded-For is the client", async () => {
      const handler = await protectedHandler({ TRUST_PROXY: "true" });
      const attempt = async (client: string, last: string) => (await wrongAttempt(handler, 0, { "X-Forwarded-For": `${client}, ${last}` })).status;
      for (let i = 0; i <= RATE_LIMIT_PER_IP; i++) expect(await attempt(`203.0.113.${i}`, "10.0.0.1")).toBe(401);
      for (let i = 1; i < RATE_LIMIT_PER_IP; i++) expect(await attempt("203.0.113.0", `10.0.1.${i}`)).toBe(401);
      expect(await attempt("203.0.113.0", "10.0.1.99")).toBe(429);
    });

    test("CF-Connecting-IP is dropped, and the log says so once without the address", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const handler = await protectedHandler({ TRUST_PROXY: "true" });
      const attempt = (i: number) => wrongAttempt(handler, i, { "X-Forwarded-For": "203.0.113.1" });
      for (let i = 0; i < RATE_LIMIT_PER_IP; i++) expect((await attempt(i)).status).toBe(401);
      expect((await attempt(RATE_LIMIT_PER_IP)).status).toBe(429);
      const lines = warn.mock.calls.map((args) => args.join(" ")).filter((line) => line.includes("CF-Connecting-IP"));
      expect(lines).toEqual([expect.stringContaining("TRUSTED_PROXY_HOPS")]);
      expect(lines[0]).not.toContain("198.51.100.");
    });
  });

  test("the internal port drops CF-Connecting-IP", async () => {
    const request = new Request("http://localhost:8789/internal/cron", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.1" } });
    await createNodeHandler(buildNodeRuntime({ TRUST_PROXY: "true" }), "internal")(request);
    expect(request.headers.has("CF-Connecting-IP")).toBe(false);
  });

  test("nothing is logged about CF-Connecting-IP when the header is absent or no proxy is trusted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const health = (headers: Record<string, string>) => new Request("http://localhost:8788/api/v1/health", { headers });
    await createNodeHandler(buildNodeRuntime({ TRUST_PROXY: "true" }))(health({ "X-Forwarded-For": "203.0.113.1" }));
    await createNodeHandler(buildNodeRuntime({}))(health({ "CF-Connecting-IP": "198.51.100.1" }));
    await createNodeHandler(buildNodeRuntime({ TRUST_PROXY: "true" }), "internal")(health({ "CF-Connecting-IP": "198.51.100.1" }));
    expect(warn.mock.calls.flat().join("\n")).not.toContain("CF-Connecting-IP");
  });
});

test("the health check answers a probe by address, and nothing else does", async () => {
  const handler = createNodeHandler(buildNodeRuntime({
    BASE_URL: "https://serve.example.com",
    SITE_HOST_SUFFIX: ".sites.example.net",
    SITE_REGISTRABLE_DOMAIN: "example.net",
  }));
  const probe = (path: string, host: string) => handler(new Request(`http://${host}${path}`, { headers: { Host: host } }));
  for (const host of ["10.0.3.7:8788", "[fd00::7]:8788"]) {
    expect((await probe("/api/v1/health", host)).status).toBe(200);
    expect((await probe("/api/v1/assets", host)).status).toBe(404);
  }
  expect((await probe("/api/v1/health", "unknown.example.org")).status).toBe(404);
});

describe("the Node runtime's compat host gate (ADR-019 §5)", () => {
  const request = (path: string, method = "GET") =>
    new Request(`http://localhost:8788${path}`, { method, headers: { Host: "storage.localhost:8788" } });
  const layerOn = () => createNodeHandler(buildNodeRuntime({ COMPAT_GCS_HOST: "storage.localhost:8788" }));

  test("every path on the API host reaches the app, the XML read path included", async () => {
    const res = await layerOn()(request("/media/assets/a.txt"));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("<Code>AuthenticationRequired</Code>");
  });

  test("a trailing-dot API host passes the gate as the API host", async () => {
    for (const host of ["storage.localhost.:8788", "storage.localhost."]) {
      const res = await layerOn()(new Request("http://localhost:8788/api/v1/health", { headers: { Host: host } }));
      expect(res.status).toBe(401);
      expect(await res.text()).toContain("<Code>AuthenticationRequired</Code>");
    }
  });

  test("the cron endpoint is not reachable on the API host", async () => {
    const res = await layerOn()(request("/internal/cron", "POST"));
    expect(res.headers.get("Content-Type")).toBe("application/xml; charset=UTF-8");
  });

  test.each(["ACCOUNTS_URL", "EXTERNAL_DIRECTORY_URL"])("with only %s set, the external directory identifies a signed-in caller", async (setting) => {
    const asked = vi.fn(async (_url: string) => Response.json({ id: "dir-user" }));
    vi.stubGlobal("fetch", asked);
    try {
      const { tenancy } = buildNodeRuntime({
        OIDC_ISSUER_URL: "https://issuer.example.test/", OIDC_AUDIENCE: "serve", [setting]: "https://directory.example.test",
      }).deps;
      const { user } = await tenancy.enter({ kind: "user", sub: `idp|${setting}`, credential: new BearerCredential("t") });
      expect(user?.id).toBe("dir-user");
      expect(asked.mock.calls.map(([url]) => url)).toEqual(["https://directory.example.test/api/users/me"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("with an external directory a service credential is decided without calling it", async () => {
    const runtime = buildNodeRuntime({
      COMPAT_GCS_HOST: "storage.localhost:8788",
      SIGNING_SECRET: "node-test-signing-secret-of-32-characters",
      EXTERNAL_DIRECTORY_URL: "http://127.0.0.1:1",
      OIDC_ISSUER_URL: "https://issuer.example.test/",
      OIDC_AUDIENCE: "serve",
    });
    await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
    await runtime.deps.compat.insertBucket({ name: "media" as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
    const { credential, keyFile } = await issueCredential({
      projectId: "p1", bucket: "media" as BucketName, role: "viewer", label: null, createdBy: "u1",
      apiOrigin: "http://storage.localhost:8788", now: Date.now(),
    });
    await runtime.deps.compat.insertCredential(credential);
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/devstorage.full_control" })
      .setProtectedHeader({ alg: "RS256", kid: keyFile.private_key_id })
      .setIssuer(keyFile.client_email).setAudience(keyFile.token_uri).setIssuedAt(now).setExpirationTime(now + 3600)
      .sign(await importPKCS8(keyFile.private_key, "RS256"));
    const handler = createNodeHandler(runtime);
    const token = await handler(new Request("http://localhost:8788/token", {
      method: "POST",
      headers: { Host: "storage.localhost:8788", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    }));
    expect(token.status).toBe(200);
    const { access_token } = await token.json() as { access_token: string };
    const res = await handler(new Request("http://localhost:8788/storage/v1/b/media/o/missing", {
      headers: { Host: "storage.localhost:8788", Authorization: `Bearer ${access_token}` },
    }));
    expect(res.status).toBe(404);
  });

  test("with the layer off, the same host keeps the API-only 404", async () => {
    const res = await createNodeHandler(buildNodeRuntime({}))(request("/media/a.txt"));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "Not found" });
  });
});

describe("the startup line about files", () => {
  const bucket = {
    OBJECT_STORE_ENDPOINT: "https://s3.test",
    OBJECT_STORE_ACCESS_KEY_ID: "key-id",
    OBJECT_STORE_SECRET_ACCESS_KEY: "secret",
    OBJECT_STORE_BUCKET: "files",
  };
  const sqlite = { SQLITE_PATH: "serve.sqlite" };

  test.each([
    { name: "nothing", env: {}, advice: "set OBJECT_STORE_* and SQLITE_PATH" },
    { name: "only a database file", env: sqlite, advice: "set OBJECT_STORE_* and SQLITE_PATH" },
    { name: "only a bucket", env: bucket, advice: "set SQLITE_PATH" },
  ])("with $name set, says that files are lost and what to set", ({ env, advice }) => {
    expect(describeFileStorage(loadConfig(env))).toContain(advice);
  });

  const remote = { DATABASE_URL: "http://localhost:8080" };

  test.each([sqlite, remote])("with a bucket and %o, names the bucket and gives no warning", (database) => {
    expect(describeFileStorage(loadConfig({ ...bucket, ...database }))).toBe("bucket files at https://s3.test");
  });

  test("with only a remote database, does not advise SQLITE_PATH, which it excludes", () => {
    expect(describeFileStorage(loadConfig(remote))).toContain("set OBJECT_STORE_* to keep them");
  });
});

test("DATABASE_URL never falls back to a local database", () => {
  expect(() => buildNodeRuntime({ DATABASE_URL: "http://localhost:8080" })).toThrow(/openNodeRuntime/);
});

test.each([["on", 1], ["off", 0], [undefined, 0]])("ORIGINAL_VERSIONS=%s gives a new asset %i versions", async (setting, count) => {
  const { deps } = buildNodeRuntime({ ORIGINAL_VERSIONS: setting });
  await deps.writes.createAsset({ asset: { id: ASSET_ID, filename: "a.txt", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0 } });
  expect(await deps.versions.count(ASSET_ID)).toBe(count);
  expect(deps.originalVersions.mode).toBe(setting ?? "off");
});

test("only public API paths return problems for a large request body", async () => {
  const handle = createNodeHandler(buildNodeRuntime({}));
  for (const path of ["/api/v1/projects", "/api/%761/projects", "/internal/cron", "/api/internal/jobs", "/api/v10", "/other"]) {
    const res = await handle(new Request("http://localhost" + path, {
      method: "POST", body: "x", headers: { "Content-Length": "3000000" },
    }));
    expect(res.status).toBe(413);
    const detail = "The request body is larger than 2097152 bytes";
    expect(await res.json()).toEqual(path.endsWith("/projects")
      ? { title: "Content Too Large", status: 413, code: "body_too_large", detail }
      : { error: detail });
  }
});

test("a path decoded as an API route uses its error format", async () => {
  const handle = createNodeHandler(buildNodeRuntime({}));
  const res = await handle(new Request("http://localhost/%61pi/v1/missing"));
  expect(await res.json()).toMatchObject({ status: 404, code: "route_not_found" });
});

test("a large body sent to a site stays outside the REST API", async () => {
  const runtime = buildNodeRuntime({ BASE_URL: "https://api.example.test" });
  const handle = createNodeHandler({ ...runtime, deps: { ...runtime.deps, siteHostSuffix: ".sites.example.org" } });
  const res = await handle(new Request("https://map.sites.example.org/api/v1/projects", {
    method: "POST", body: "x", headers: { "Content-Length": "3000000" },
  }));
  expect(await res.json()).toEqual({ error: "The request body is larger than 2097152 bytes" });
});

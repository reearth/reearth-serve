import { generateKeyPairSync } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { accessToken, API, bearer, compatFixture, keyFor, onApi } from "../../adapters/memory/gcs-fixture";
import { MOUNT, zipOf } from "../../adapters/memory/mount-fixture";
import { SubrequestBudget } from "../cleanup/usecase";
import type { BucketName } from "./model";
import { retryDelay } from "./import";
import { MAX_NOTICE_ATTEMPTS, sendNotices } from "./notice";
import { JWKS_PATH, parseNoticeConfig } from "./notice-config";

const media = "media" as BucketName;
const ZIP = "assets/aa/bb/city.zip";
const jwk = (kid: string, bits = 2048) => ({ ...generateKeyPairSync("rsa", { modulusLength: bits }).privateKey.export({ format: "jwk" }), kid });
const [signing, next] = [jwk("k1"), jwk("k2")];
const AUDIENCE = "https://app.example.test/api/notify";

type Got = { path: string; headers: http.IncomingHttpHeaders; body: { message: { data: string; messageId: string; publishTime: string }; subscription: string } };
const got: Got[] = [];
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let url: string;
const receiver = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    got.push({ path: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) as Got["body"] });
    answer(req, res);
  });
});
beforeAll(async () => {
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/api/notify`;
  answer = (_, res) => void res.writeHead(200).end();
});
afterEach(() => {
  got.length = 0;
  answer = (_, res) => void res.writeHead(200).end();
  vi.restoreAllMocks();
});
afterAll(() => new Promise<void>((resolve) => { receiver.closeAllConnections(); receiver.close(() => resolve()); }));

const settings = (over: Record<string, unknown> = {}) => ({
  url, audience: AUDIENCE, projectId: "p1", bucket: "media", messageType: "archive_extracted", metadataKey: "app-id", idField: "assetId", ...over,
});
const configOf = (over: Record<string, unknown> = {}, keys: unknown[] = [signing, next]) =>
  parseNoticeConfig({ notice: JSON.stringify(settings(over)), key: JSON.stringify({ keys }) }, API);

async function noticing(over: Record<string, unknown> = {}) {
  const f = await compatFixture({ compatNotice: configOf(over) });
  await f.compat.deleteBucket("p1", media, 0);
  await f.compat.insertBucket({ name: media, projectId: "p1", mount: MOUNT, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  const auth = bearer(await accessToken(f, await keyFor(f, "editor")));
  const clock = { at: Date.now() };
  return {
    ...f, clock,
    put: async (key: string, body: Uint8Array | string, id?: string) => {
      const res = await onApi(f, `/media/${key}`, {
        method: "PUT", body: body as BodyInit,
        headers: { ...auth, "Content-Length": String(body.length), ...(id !== undefined && { "x-goog-meta-app-id": id }) },
      });
      expect(res.status).toBe(200);
    },
    tag: async (key: string, id: string | null) => {
      const res = await onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(key)}`, {
        method: "PATCH", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ metadata: { "app-id": id } }),
      });
      expect(res.status).toBe(200);
    },
    remove: (key: string) => onApi(f, `/storage/v1/b/media/o/${encodeURIComponent(key)}`, { method: "DELETE", headers: auth }),
    async pass() {
      clock.at = Math.max(clock.at, Date.now());
      return sendNotices(f.deps, new SubrequestBudget(100_000), () => clock.at);
    },
  };
}
const said = () => got.map(({ body }) => JSON.parse(atob(body.message.data)) as Record<string, string>);

describe("the notice", () => {
  test("is what a push consumer accepts: signed by a published key, for the audience, from the account", async () => {
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "asset-9");
    expect(await f.pass()).toEqual({ sent: 1, pending: 0, dropped: 0, failed: 0 });
    expect(got).toHaveLength(1);
    const { headers, body } = got[0];
    expect(said()).toEqual([{ type: "archive_extracted", assetId: "asset-9", status: "done" }]);
    expect(body).toMatchObject({ message: { attributes: { bucketId: "media", objectId: ZIP }, messageId: expect.any(String) as string, publishTime: expect.stringMatching(/^\d{4}-/) as string }, subscription: "projects/p1/subscriptions/media" });

    const published = await onApi(f, JWKS_PATH);
    expect(published.status).toBe(200);
    const keys = await published.json() as JSONWebKeySet;
    expect(keys.keys.map((key) => Object.keys(key).sort())).toEqual([["alg", "e", "kid", "kty", "n", "use"], ["alg", "e", "kid", "kty", "n", "use"]]);
    const { payload, protectedHeader } = await jwtVerify(headers.authorization!.replace("Bearer ", ""), createLocalJWKSet(keys), { issuer: API, audience: AUDIENCE });
    expect(protectedHeader).toMatchObject({ alg: "RS256", kid: "k1" });
    expect(payload).toMatchObject({ email: "archive-notice@storage.example.test", email_verified: true, sub: "archive-notice@storage.example.test" });
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(300);
  });

  test("goes once per version, whether the id comes with the write or after it", async () => {
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"));
    expect(await f.pass()).toMatchObject({ sent: 0 });
    await f.tag(ZIP, "one");
    await f.tag(ZIP, "one");
    await f.pass();
    await f.tag(ZIP, "one");
    await f.pass();
    expect(said().map((n) => n.assetId)).toEqual(["one"]);
    await f.put(ZIP, zipOf("b.json"), "two");
    await f.pass();
    expect(said().map((n) => n.assetId)).toEqual(["one", "two"]);
    expect(new Set(got.map((g) => g.body.message.messageId)).size).toBe(2);
  });

  test("says failed for an archive whose entries can never be read", async () => {
    const f = await noticing();
    await f.put("assets/aa/bb/x.7z", "7z", "seven");
    await f.put("assets/aa/cc/broken.zip", "no zip", "broken");
    await f.pass();
    expect(said()).toEqual(expect.arrayContaining([
      { type: "archive_extracted", assetId: "seven", status: "failed" }, { type: "archive_extracted", assetId: "broken", status: "failed" },
    ]));
    expect(got).toHaveLength(2);
  });

  test("is sent for nothing else", async () => {
    const f = await noticing();
    await f.put("assets/aa/bb/photo.jpg", "x", "photo");
    await f.put("loose.zip", zipOf("a"), "outside the mount");
    await f.put(ZIP, zipOf("a"));
    expect(await f.pass()).toEqual({ sent: 0, pending: 0, dropped: 0, failed: 0 });
    const other = await noticing({ bucket: "other" });
    await other.put(ZIP, zipOf("a"), "x");
    await other.pass();
    const stranger = await noticing({ projectId: "p2" });
    await stranger.put(ZIP, zipOf("a"), "x");
    await stranger.pass();
    expect(got).toEqual([]);
  });

  test("waits for a storage that fails, instead of calling the archive failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "x");
    const away = [vi.spyOn(f.storage, "get"), vi.spyOn(f.storage, "head")]
      .map((read) => read.mockRejectedValue(new Error("storage is away")));
    expect(await f.pass()).toMatchObject({ pending: 1, failed: 0, sent: 0 });
    for (const read of away) read.mockRestore();
    f.clock.at += retryDelay(1);
    expect(await f.pass()).toMatchObject({ sent: 1 });
    expect(said().map((n) => n.status)).toEqual(["done"]);
  });
});

describe("a notice that is not taken", () => {
  test.each<[string, (req: http.IncomingMessage, res: http.ServerResponse) => void]>([
    ["an error", (_, res) => void res.writeHead(500).end("their words")],
    ["a redirect, which is not followed", (_, res) => void res.writeHead(307, { Location: "/elsewhere" }).end()],
    ["a hung up connection", (req) => void req.socket.destroy()],
  ])("for %s goes again later with the same message id", async (_, refuse) => {
    answer = refuse;
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "x");
    expect(await f.pass()).toMatchObject({ pending: 1, sent: 0 });
    expect(await f.pass()).toMatchObject({ pending: 0, sent: 0 });
    answer = (_req, res) => void res.writeHead(204).end();
    f.clock.at += retryDelay(1);
    expect(await f.pass()).toMatchObject({ sent: 1 });
    expect(got.map((g) => g.path)).toEqual(["/api/notify", "/api/notify"]);
    expect(got[0].body.message).toEqual(got[1].body.message);
    expect(JSON.stringify([...f.compat.notices.rows.values()])).not.toContain("their words");
  });

  test("is given up at the last attempt", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    answer = (_, res) => void res.writeHead(400).end();
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "x");
    for (let i = 1; i <= MAX_NOTICE_ATTEMPTS; i++) {
      await f.pass();
      f.clock.at += retryDelay(i);
    }
    expect(got).toHaveLength(MAX_NOTICE_ATTEMPTS);
    expect(await f.pass()).toEqual({ sent: 0, pending: 0, dropped: 0, failed: 0 });
    expect([...f.compat.notices.rows.values()]).toMatchObject([{ state: "failed", error: "status_400" }]);
  });

  test("after a sender died between the send and its record goes again as the same message", async () => {
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "x");
    vi.spyOn(f.compat.notices, "settle").mockRejectedValueOnce(new Error("died"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await f.pass()).toMatchObject({ sent: 0 });
    f.clock.at += 5 * 60 * 1000;
    expect(await f.pass()).toMatchObject({ sent: 1 });
    expect(got[0].body.message.messageId).toBe(got[1].body.message.messageId);
  });
});

describe("a notice that is owed no longer", () => {
  test.each<[string, string, (f: Awaited<ReturnType<typeof noticing>>) => Promise<unknown>]>([
    ["the version was replaced", "superseded", (f) => f.put(ZIP, zipOf("b.json"))],
    ["the id was taken off", "no_id", (f) => f.tag(ZIP, null)],
  ])("is dropped once %s", async (_, error, before) => {
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "x");
    await before(f);
    expect(await f.pass()).toMatchObject({ dropped: 1, sent: 0 });
    expect([...f.compat.notices.rows.values()]).toMatchObject([{ state: "dropped", error }]);
    expect(got).toEqual([]);
  });

  test("goes with a deleted object", async () => {
    const f = await noticing();
    await f.put(ZIP, zipOf("a.json"), "x");
    expect((await f.remove(ZIP)).status).toBe(204);
    await f.pass();
    expect(got).toEqual([]);
  });

  test("is dropped a day after a write that never ended", async () => {
    const f = await noticing();
    await f.compat.notices.add({ objectRef: "ghost", assetId: "ghost", bucket: media, key: ZIP as never }, f.clock.at);
    expect(await f.pass()).toMatchObject({ pending: 1 });
    f.clock.at += 24 * 60 * 60 * 1000;
    expect(await f.pass()).toMatchObject({ dropped: 1 });
  });
});

describe("the settings", () => {
  const parse = (notice: unknown, key: unknown, origin: string | null = API) => () =>
    parseNoticeConfig({ notice: notice === undefined ? undefined : JSON.stringify(notice), key: key === undefined ? undefined : JSON.stringify(key) }, origin);
  const keys = { keys: [signing] };

  test("unset is off, and no key set is served", async () => {
    expect(parse(undefined, undefined)()).toBeNull();
    expect((await onApi(await compatFixture(), JWKS_PATH)).status).not.toBe(200);
  });

  test.each<[string, () => unknown, RegExp]>([
    ["no key", () => parse(settings(), undefined)(), /together/],
    ["no notice", () => parse(undefined, keys)(), /together/],
    ["no GCS host", () => parse(settings(), keys, null)(), /COMPAT_GCS_HOST/],
    ["http", () => parse(settings({ url: "http://app.example.test/" }), keys)(), /url must be https/],
    ["credentials in the url", () => parse(settings({ url: "https://u:p@app.example.test/" }), keys)(), /url must be https/],
    ["a missing field", () => parse(settings({ audience: "" }), keys)(), /audience is missing/],
    ["an unknown field", () => parse(settings({ extra: 1 }), keys)(), /field other than/],
    ["an id field that is taken", () => parse(settings({ idField: "status" }), keys)(), /already has/],
    ["a public key", () => parse(settings(), { keys: [{ kty: "RSA", kid: "k", n: signing.n, e: signing.e }] })(), /not a complete private key/],
    ["a short key", () => parse(settings(), { keys: [jwk("s", 1024)] })(), /2048/],
    ["one kid twice", () => parse(settings(), { keys: [signing, { ...next, kid: "k1" }] })(), /one kid/],
    ["no keys", () => parse(settings(), { keys: [] })(), /1 to 3/],
  ])("%s stops the runtime from starting", (_, start, message) => {
    expect(start).toThrow(message);
  });

  test("no refusal repeats the key", () => {
    for (const broken of [{ keys: [{ ...signing, kid: undefined }] }, { keys: [{ ...signing, q: "!" }] }]) {
      let message = "";
      try { parse(settings(), broken)(); } catch (e) { message = String(e); }
      expect(message).toMatch(/COMPAT_NOTICE_KEY/);
      expect(message).not.toContain(signing.d!);
    }
  });
});

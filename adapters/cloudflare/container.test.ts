import { describe, expect, test, vi } from "vitest";

// The real base class needs the `cloudflare:workers` runtime.
const { stop, destroy } = vi.hoisted(() => ({ stop: vi.fn(), destroy: vi.fn(async () => {}) }));
vi.mock("@cloudflare/containers", () => ({
  Container: class {
    private kept = new Map<string, unknown>();
    ctx = {
      storage: {
        get: async (key: string) => this.kept.get(key),
        put: async (key: string, value: unknown) => { this.kept.set(key, value); },
        delete: async (key: string) => this.kept.delete(key),
      },
    };
    async onActivityExpired() { stop(); }
    destroy() { return destroy(); }
  },
}));

import { MemoryFileStorage } from "../memory/storage";
import { RunGrantCodec } from "../../core/container/grant";
import { CloudflareContainerLauncher, ThumbnailContainer } from "./container";
import { PermanentThumbnailFailure } from "../../core/thumbnail/port";

const objectStore = {
  endpoint: "https://acct.r2.cloudflarestorage.com",
  accessKeyId: "test-key-id",
  secretAccessKey: "test-secret-key",
  bucket: "bkt",
};

function launcherWith(answer: Response) {
  const calls: { envVars: Record<string, string>; request: Record<string, unknown> }[] = [];
  const thumbnailGenerator = {
    idFromName: (name: string) => name,
    get: () => ({
      generate: async (envVars: Record<string, string>, request: Record<string, unknown>) => {
        calls.push({ envVars, request });
        return answer;
      },
    }),
  } as unknown as DurableObjectNamespace;
  const launcher = new CloudflareContainerLauncher({
    storage: new MemoryFileStorage(),
    archiveExtractor: null,
    thumbnailGenerator,
    baseUrl: "https://serve.example",
    objectStore,
    scopedCredentials: undefined,
    internalApiSecret: null,
    archiveIndex: false,
  });
  return { calls, launcher };
}

const answered = () => new Response('{"ok":true,"sizes":["xs","sm"]}');

const params = { assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/my photo.png", contentType: "image/png" };

describe("ThumbnailContainer", () => {
  const containerWith = (containerFetch: () => Promise<Response>, startAndWaitForPorts = async () => {}) =>
    Object.assign(new (ThumbnailContainer as unknown as new () => ThumbnailContainer)(), { startAndWaitForPorts, containerFetch });

  test("gives its instance back as soon as it has answered, and the answer can still be read", async () => {
    destroy.mockClear();
    let gone = false;
    destroy.mockImplementationOnce(async () => { gone = true; });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (gone) return controller.error(new Error("the container is gone"));
        controller.enqueue(new TextEncoder().encode('{"permanent":true,"error":"not an image"}'));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const res = await containerWith(async () => new Response(body, { status: 422 })).generate({}, {});
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ permanent: true, error: "not an image" });
  });

  test.each([
    ["the run", containerWith(async () => { throw new Error("gone"); }), "gone"],
    ["the start", containerWith(async () => new Response(), async () => { throw new Error("no instance"); }), "no instance"],
  ])("gives its instance back when %s fails", async (_, container, message) => {
    destroy.mockClear();
    await expect(container.generate({}, {})).rejects.toThrow(message);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test("keeps its instance while another run for the same image goes on", async () => {
    destroy.mockClear();
    const finish: (() => void)[] = [];
    const container = containerWith(() => new Promise((resolve) => finish.push(() => resolve(new Response("{}")))));
    const runs = [container.generate({}, {}), container.generate({}, {})];
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[0]();
    await runs[0];
    expect(destroy).not.toHaveBeenCalled();
    finish[1]();
    await runs[1];
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  describe("an image the container dies on", () => {
    const own = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    // What the base class answers when the connection to the container is lost.
    const died = async () => new Response("Container suddenly disconnected, try again", { status: 500 });
    const attempt = (container: ThumbnailContainer) => container.generate({}, {}).then((res) => res.status, (e: Error) => e.message);
    const NOT_RUN = expect.stringMatching(/^not run again/);

    test.each([["answers for it", died], ["throws", async () => { throw new Error("gone"); }]])(
      "gets three runs for one message, and three more hours later, when the base class %s", async (_, fetch) => {
        const run = vi.fn(fetch);
        const container = containerWith(run);
        for (let i = 0; i < 3; i++) expect(await attempt(container)).not.toEqual(NOT_RUN);
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 131 * 60_000 });
        for (let i = 0; i < 8; i++) expect(await attempt(container)).toEqual(NOT_RUN);
        expect(run).toHaveBeenCalledTimes(3);
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60_000 });
        for (let i = 0; i < 4; i++) await attempt(container);
        vi.useRealTimers();
        expect(run).toHaveBeenCalledTimes(6);
      });

    test("runs that never came back count as well", async () => {
      const run = vi.fn(() => new Promise<Response>(() => {}));
      const container = containerWith(run);
      for (let i = 0; i < 3; i++) {
        void container.generate({}, {});
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(i + 1));
      }
      expect(await attempt(container)).toEqual(NOT_RUN);
      expect(run).toHaveBeenCalledTimes(3);
    });

    test("a failed start and an error of the object store do not count", async () => {
      const waiting = containerWith(died, async () => { throw new Error("no instance"); });
      for (let i = 0; i < 6; i++) expect(await attempt(waiting)).toBe("no instance");
      const failing = containerWith(async () => own(500, { ok: false, error: "put failed" }));
      for (let i = 0; i < 6; i++) expect(await attempt(failing)).toBe(500);
    });

    test("an answer of the container starts the count again", async () => {
      const answers = [died, died, async () => own(500, { error: "put failed" }), died, died, died];
      const container = containerWith(() => answers.shift()!());
      for (let i = 0; i < 6; i++) expect(await attempt(container)).toBe(500);
      expect(await attempt(container)).toEqual(NOT_RUN);
    });
  });

  test("a stop that never ends holds up the next run for ten seconds at most", async () => {
    destroy.mockImplementationOnce(() => new Promise<void>(() => {}));
    vi.useFakeTimers();
    const container = containerWith(async () => new Response("{}"));
    await container.generate({}, {});
    const next = container.generate({}, {});
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect((await next).status).toBe(200);
  });

  test("a run that starts while the instance is being stopped waits for it", async () => {
    destroy.mockClear();
    let stopped = () => {};
    destroy.mockImplementationOnce(() => new Promise<void>((resolve) => { stopped = resolve; }));
    const start = vi.fn(async () => {});
    const container = containerWith(async () => new Response("{}"), start);
    await container.generate({}, {});
    const next = container.generate({}, {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(start).toHaveBeenCalledTimes(1);
    stopped();
    expect((await next).status).toBe(200);
    expect(start).toHaveBeenCalledTimes(2);
  });

  test("an instance that cannot be stopped does not cost the answer", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    destroy.mockRejectedValueOnce(new Error("busy"));
    expect((await containerWith(async () => new Response("{}")).generate({}, {})).status).toBe(200);
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    logged.mockRestore();
  });

  test.each(["answers", "fails"])("is not stopped as idle until a run %s", async (end) => {
    stop.mockClear();
    let settle = () => {};
    const answer = new Promise<Response>((resolve, reject) => {
      settle = end === "answers" ? () => resolve(new Response("{}")) : () => reject(new Error("gone"));
    });
    const container = Object.assign(new (ThumbnailContainer as unknown as new () => ThumbnailContainer)(), {
      startAndWaitForPorts: async () => {},
      containerFetch: () => answer,
    });
    const run = container.generate({}, {}).catch(() => null);
    await container.onActivityExpired();
    expect(stop).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 14 * 60_000 });
    await container.onActivityExpired();
    expect(stop).not.toHaveBeenCalled();
    vi.useRealTimers();
    settle();
    await run;
    await container.onActivityExpired();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

test("a thumbnail container whose run never ends is stopped after a quarter of an hour", async () => {
  stop.mockClear();
  const container = Object.assign(new (ThumbnailContainer as unknown as new () => ThumbnailContainer)(), {
    startAndWaitForPorts: async () => {},
    containerFetch: () => new Promise<Response>(() => {}),
  });
  void container.generate({}, {});
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
  await container.onActivityExpired();
  vi.useRealTimers();
  expect(stop).toHaveBeenCalledTimes(1);
});

describe("CloudflareContainerLauncher.generateThumbnails", () => {
  test("passes no object store key to the container", async () => {
    const { calls, launcher } = launcherWith(answered());
    await launcher.generateThumbnails(params);
    expect(calls).toHaveLength(1);
    expect(calls[0].envVars).toEqual({});
    expect(JSON.stringify(calls)).not.toContain(objectStore.secretAccessKey);
  });

  test("signs one URL for the source and one for each size", async () => {
    const { calls, launcher } = launcherWith(answered());
    await launcher.generateThumbnails(params);
    const { sourceUrl, thumbnailUrls } = calls[0].request as {
      sourceUrl: string;
      thumbnailUrls: Record<string, string>;
    };
    const paths = Object.fromEntries(
      Object.entries({ source: sourceUrl, ...thumbnailUrls }).map(([name, url]) => [name, new URL(url).pathname]),
    );
    expect(paths).toEqual({
      source: "/bkt/assets/a1/v/v1/my%20photo.png",
      xs: "/bkt/assets/a1/v/v1/_thumbs/xs.webp",
      sm: "/bkt/assets/a1/v/v1/_thumbs/sm.webp",
      md: "/bkt/assets/a1/v/v1/_thumbs/md.webp",
      lg: "/bkt/assets/a1/v/v1/_thumbs/lg.webp",
    });
    for (const url of [sourceUrl, ...Object.values(thumbnailUrls)]) {
      expect(new URL(url).searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
      expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("900");
    }
  });

  test("writes a first upload's thumbnails next to the asset", async () => {
    const { calls, launcher } = launcherWith(answered());
    await launcher.generateThumbnails({ ...params, versionId: undefined });
    const { thumbnailUrls } = calls[0].request as { thumbnailUrls: Record<string, string> };
    expect(new URL(thumbnailUrls.xs).pathname).toBe("/bkt/assets/a1/_thumbs/xs.webp");
  });

  test("returns the sizes the container wrote", async () => {
    const { launcher } = launcherWith(answered());
    expect(await launcher.generateThumbnails(params)).toEqual({ sizes: ["xs", "sm"] });
  });

  test("a refusal is permanent and carries the container's reason", async () => {
    const { launcher } = launcherWith(new Response('{"ok":false,"permanent":true,"error":"not an image"}', { status: 422 }));
    await expect(launcher.generateThumbnails(params)).rejects.toThrow(new PermanentThumbnailFailure("not an image"));
  });

  test("a failed answer carries no signed URL, whoever wrote it", async () => {
    const { calls, launcher } = launcherWith(new Response("ok", { status: 502 }));
    await launcher.generateThumbnails(params).catch(() => {});
    const { sourceUrl } = calls[0].request as { sourceUrl: string };
    const echoing = launcherWith(new Response(`upstream failed: ${sourceUrl}`, { status: 502 }));
    await expect(echoing.launcher.generateThumbnails(params)).rejects.toThrow(/^container returned 502$/);
  });
});

const day = 24 * 60 * 60 * 1000;
const SECRET = "shared-secret-of-32-characters-or-more";
const codec = new RunGrantCodec(SECRET);

function extractionLauncher(internalApiSecret = SECRET, own: { scopedCredentials?: string; endpoint?: string } = {}) {
  const startExtraction = vi.fn(async (_env: Record<string, string>) => "started");
  const namespace = { idFromName: (name: string) => name, get: () => ({ startExtraction }) };
  const containers = new CloudflareContainerLauncher({
    archiveExtractor: namespace as unknown as DurableObjectNamespace,
    thumbnailGenerator: null,
    storage: new MemoryFileStorage(),
    baseUrl: "https://serve.example.test",
    objectStore: { endpoint: own.endpoint ?? "https://store.example.test", accessKeyId: "key", secretAccessKey: "secret", bucket: "bucket" },
    scopedCredentials: own.scopedCredentials,
    internalApiSecret,
    archiveIndex: false,
  });
  return { containers, startExtraction };
}

test("an extraction gets a grant for its own job instead of the shared secret", async () => {
  const { containers, startExtraction } = extractionLauncher();
  const archiveKey = "assets/a1/v/v1/data.zip";
  await containers.launchArchiveExtractor({ jobId: "j1", assetId: "a1", versionId: "v1", archiveKey, archiveFilename: "data.zip", archiveFormat: "zip" });

  const [env] = startExtraction.mock.calls[0];
  expect(Object.values(env)).not.toContain(SECRET);
  expect(await codec.verifyBearer(env.INTERNAL_API_SECRET, Date.now() + day)).toMatchObject({
    kind: "extract", jobId: "j1", assetId: "a1", versionId: "v1", sourceKey: archiveKey,
  });
  expect(await codec.verifyBearer(env.INTERNAL_API_SECRET, Date.now() + 1.1 * day)).toBeNull();
});

test("a hash verification gets a grant of its own kind", async () => {
  const { containers, startExtraction } = extractionLauncher();
  await containers.verifyIntegrity({ jobId: "j2", assetId: "a1", objectKey: "blobs/ab/cd" });

  const [env] = startExtraction.mock.calls[0];
  expect(Object.values(env)).not.toContain(SECRET);
  expect(await codec.verifyBearer(env.INTERNAL_API_SECRET, Date.now() + day)).toMatchObject({
    kind: "verify", jobId: "j2", assetId: "a1", sourceKey: "blobs/ab/cd",
  });
});

test("a secret that a container could guess signs nothing", async () => {
  const { containers, startExtraction } = extractionLauncher("x".repeat(31));
  const extraction = { jobId: "j1", assetId: "a1", archiveKey: "assets/a1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip" as const };
  await expect(containers.launchArchiveExtractor(extraction)).rejects.toThrow("INTERNAL_API_SECRET with at least 32");
  await expect(containers.verifyIntegrity({ jobId: "j2", assetId: "a1", objectKey: "blobs/ab/cd" })).rejects.toThrow("INTERNAL_API_SECRET with at least 32");
  expect(startExtraction).not.toHaveBeenCalled();
});

describe("R2_SCOPED_CREDENTIALS", () => {
  const extraction = { jobId: "j1", assetId: "a1", archiveKey: "blobs/ab/cd", archiveFilename: "data.zip", archiveFormat: "zip" as const };
  const verification = { jobId: "j2", assetId: "a1", objectKey: "blobs/ab/cd" };
  const endpoint = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
  const stored = ({ calls }: { calls: [Record<string, string>][] }) =>
    calls.map(([env]) => Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("OBJECT_STORE_"))));

  test.each([undefined, "false"])("%s: a run gets the key as before", async (scopedCredentials) => {
    const { containers, startExtraction } = extractionLauncher(SECRET, { scopedCredentials, endpoint });
    await containers.launchArchiveExtractor(extraction);
    await containers.verifyIntegrity(verification);
    const key = { OBJECT_STORE_ENDPOINT: endpoint, OBJECT_STORE_ACCESS_KEY_ID: "key", OBJECT_STORE_SECRET_ACCESS_KEY: "secret", OBJECT_STORE_BUCKET: "bucket" };
    expect(stored(startExtraction.mock)).toEqual([key, key]);
  });

  test("true: no run gets the key itself", async () => {
    const { containers, startExtraction } = extractionLauncher(SECRET, { scopedCredentials: "true", endpoint });
    await containers.launchArchiveExtractor(extraction);
    await containers.verifyIntegrity(verification);
    const runs = stored(startExtraction.mock);
    expect(runs.map((env) => Object.values(env).includes("secret"))).toEqual([false, false]);
    expect(runs.map((env) => Object.keys(env).filter((name) => name.endsWith("SESSION_TOKEN")))).toEqual([
      ["OBJECT_STORE_SESSION_TOKEN", "OBJECT_STORE_SOURCE_SESSION_TOKEN"], ["OBJECT_STORE_SESSION_TOKEN"],
    ]);
  });

  test.each([
    ["the endpoint is not R2's", { scopedCredentials: "true" }, "R2_S3_ENDPOINT"],
    ["the setting is neither true nor false", { scopedCredentials: "yes", endpoint }, "R2_SCOPED_CREDENTIALS"],
  ])("no run starts when %s", async (_, own, reason) => {
    const { containers, startExtraction } = extractionLauncher(SECRET, own);
    await expect(containers.launchArchiveExtractor(extraction)).rejects.toThrow(reason);
    await expect(containers.verifyIntegrity(verification)).rejects.toThrow(reason);
    expect(startExtraction).not.toHaveBeenCalled();
  });
});

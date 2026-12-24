import { describe, expect, test, vi } from "vitest";

// The real base class needs the `cloudflare:workers` runtime.
const stop = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/containers", () => ({ Container: class { async onActivityExpired() { stop(); } } }));

import { MemoryFileStorage } from "../memory/storage";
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
    internalApiSecret: null,
    archiveIndex: false,
  });
  return { calls, launcher };
}

const answered = () => new Response('{"ok":true,"sizes":["xs","sm"]}');

const params = { assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/my photo.png", contentType: "image/png" };

describe("ThumbnailContainer", () => {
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

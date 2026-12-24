import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { serve, type HttpBindings } from "@hono/node-server";
import { expect, test } from "vitest";
import { writeZip } from "../../adapters/memory/zip";
import { createArchiveCache, type ArchiveCache } from "../../core/archive";
import { buildNodeRuntime } from "./deps";
import { createNodeHandler } from "./index";

test("a client that leaves a listing of a zip ends the read of the page it waited for", { timeout: 20_000 }, async () => {
  const runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BASE_URL: "http://localhost" });
  let pageAsked = (_: AbortSignal | undefined) => {};
  const asked = new Promise<AbortSignal | undefined>((resolve) => (pageAsked = resolve));
  const cache = createArchiveCache();
  /** Every view answers as it would, except that a page of a listing never comes. */
  const archives: ArchiveCache = {
    ...cache,
    async load(key, build) {
      const built = await cache.load(key, build);
      if (!built.ok) return built;
      return { ...built, view: { ...built.view, list: ({ signal }) => (pageAsked(signal), new Promise(() => {})) } };
    },
  };
  const handler = createNodeHandler({ ...runtime, deps: { ...runtime.deps, archives } });
  const server = serve({ fetch: (request, env) => handler(request, env as HttpBindings), port: 0, hostname: "127.0.0.1" }) as http.Server;
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const uploaded = await fetch(`http://127.0.0.1:${port}/api/v1/assets`, {
      method: "POST",
      headers: { "X-Filename": "a.zip" },
      body: writeZip([{ name: "a.txt", data: new Uint8Array([1]) }]) as BodyInit,
    });
    expect(uploaded.status).toBe(201);
    const { asset } = (await uploaded.json()) as { asset: { id: string } };

    const headers = { Host: "localhost", "X-Session-Id": uploaded.headers.get("X-Session-Id")! };
    const listing = http.get({ port, host: "127.0.0.1", path: `/api/v1/assets/${asset.id}/files`, headers, agent: false });
    listing.on("error", () => {});
    listing.on("response", (response) => response.on("error", () => {}));
    const signal = await asked;
    expect(signal?.aborted).toBe(false);

    listing.destroy();
    await once(signal!, "abort");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

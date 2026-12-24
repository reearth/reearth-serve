import { expect, test } from "vitest";
import { createApp } from "../../core/app";
import { png } from "../../core/thumbnail/testing";
import { buildNodeRuntime } from "./deps";

test("a request for thumbnails is refused, because nothing here would run it", async () => {
  const { deps, thumbnailQueue } = buildNodeRuntime({ BASE_URL: "http://localhost:8787", ANONYMOUS_UPLOAD_ENABLED: "true" });
  const app = createApp(deps);
  const body = png(5, 5);
  const uploaded = await app.request("/api/v1/assets", {
    method: "POST", body, headers: { "Content-Type": "image/png", "X-Filename": "a.png", "Content-Length": String(body.length) },
  });
  const { asset } = await uploaded.json() as { asset: { id: string } };
  await thumbnailQueue.receive();
  const res = await app.request(`/api/v1/assets/${asset.id}/thumbnails`, {
    method: "POST", headers: { "X-Session-Id": uploaded.headers.get("X-Session-Id")! },
  });
  expect(res.status).toBe(501);
  expect(await thumbnailQueue.depth()).toBe(0);
});

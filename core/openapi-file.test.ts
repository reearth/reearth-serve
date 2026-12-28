import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { createApp } from "./app";
import { docOnlyDeps } from "./openapi.testing";

const SNAPSHOT = new URL("../docs/openapi.json", import.meta.url);

test("docs/openapi.json matches GET /api/v1/doc", async () => {
  const response = await createApp(docOnlyDeps()).request("/api/v1/doc");
  expect(response.status).toBe(200);
  const document = `${JSON.stringify(await response.json(), null, 2)}\n`;
  if (process.env.UPDATE_OPENAPI === "1") writeFileSync(SNAPSHOT, document);

  const message = "Run npm run openapi:update to refresh docs/openapi.json";
  expect(existsSync(SNAPSHOT), message).toBe(true);
  expect(readFileSync(SNAPSHOT, "utf8"), message).toBe(document);
});

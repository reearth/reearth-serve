import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { extractionGrant, RunGrantCodec } from "../../core/container/grant";
import { callbackServer } from "./callbacks";

const SECRET = "shared-secret-of-this-test-000000";
const EXTRACTION = { jobId: "j1", assetId: "a1", archiveKey: "assets/a1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip" } as const;
const OWN_JOB = "/api/internal/jobs/j1/status";
const OWN_ASSET = "/api/internal/assets/a1/exists";

const { server, calls, unknownRequests, addJob } = callbackServer(SECRET);
const bearer = (params: Partial<{ jobId: string; assetId: string }> = {}, madeAt = Date.now(), secret = SECRET) =>
  new RunGrantCodec(secret).bearer(extractionGrant({ ...EXTRACTION, ...params }, madeAt));

async function answerTo(method: string, path: string, token?: string): Promise<number> {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: method === "POST" ? '{"status":"running"}' : undefined,
  });
  return response.status;
}

beforeAll(async () => {
  addJob(EXTRACTION);
  addJob({ jobId: "j2", assetId: "a2" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterAll(() => { server.close(); });
beforeEach(() => { calls.length = unknownRequests.length = 0; });

test("the grant of a run opens the status of its job and the check for its asset", async () => {
  expect(await answerTo("POST", OWN_JOB, await bearer())).toBe(200);
  expect(await answerTo("GET", OWN_ASSET, await bearer())).toBe(200);
  expect(calls).toEqual([{ jobId: "j1", authorized: true, body: { status: "running" } }]);
  expect(unknownRequests).toEqual([]);
});

test.each<[string, string, () => Promise<string> | undefined]>([
  ["the grant of another job", OWN_JOB, () => bearer({ jobId: "j2", assetId: "a2" })],
  ["a grant for this job and another asset", OWN_JOB, () => bearer({ assetId: "a2" })],
  ["its own grant for the status of another job", "/api/internal/jobs/j2/status", () => bearer()],
  ["an expired grant", OWN_JOB, () => bearer({}, 0)],
  ["a grant signed with another secret", OWN_JOB, () => bearer({}, Date.now(), `${SECRET}1`)],
  ["the shared secret itself", OWN_JOB, async () => SECRET],
  ["no token", OWN_JOB, () => undefined],
])("a status call with %s is refused, and recorded as such", async (_, path, token) => {
  expect(await answerTo("POST", path, await token())).toBe(401);
  expect(calls.map((c) => c.authorized)).toEqual([false]);
});

test.each<[string, string, string, () => Promise<string> | undefined]>([
  ["the check for another asset", "GET", "/api/internal/assets/a2/exists", () => bearer()],
  ["the check for its asset without a token", "GET", OWN_ASSET, () => undefined],
  ["the check for its asset with the shared secret", "GET", OWN_ASSET, async () => SECRET],
  ["a GET to another path", "GET", "/api/internal/jobs/j1", () => bearer()],
  ["a POST to another path", "POST", OWN_ASSET, () => bearer()],
])("%s is refused, and recorded as unknown", async (_, method, path, token) => {
  expect(await answerTo(method, path, await token())).toBe(401);
  expect(unknownRequests).toEqual([`${method} ${path}`]);
  expect(calls).toEqual([]);
});

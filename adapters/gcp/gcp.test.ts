import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CALLS_PER_START } from "../container/cloud-launcher";
import { CloudRunRuns } from "./cloud-run";
import { parseCloudRunJobs } from "./launcher";
import { serviceAccountToken } from "./token";

const JOB = "projects/p1/locations/europe-west1/jobs/extractor";
const EXECUTION = `${JOB}/executions/extractor-abc`;

let server: Server;
let origin: string;
let calls: { method?: string; url?: string; headers: IncomingHttpHeaders; input: unknown }[];
/** One answer for each call, in order. */
let answers: [number, unknown][];

beforeEach(async () => {
  calls = [];
  answers = [];
  server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push({ method: req.method, url: req.url, headers: req.headers, input: text ? JSON.parse(text) : undefined });
    const [status, body] = answers.shift() ?? [500, {}];
    res.writeHead(status).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => server.close());

const runs = () => new CloudRunRuns({ extract: JOB }, async () => "token", origin);

test("the token of the service account is asked for once", async () => {
  answers = [[200, { access_token: "t", expires_in: 3599, token_type: "Bearer" }]];
  const token = serviceAccountToken(origin);
  expect([await token(), await token()]).toEqual(["t", "t"]);
  expect(calls).toHaveLength(1);
  expect(calls[0].headers["metadata-flavor"]).toBe("Google");
});

test("starts an execution with the environment of the run", async () => {
  answers = [[200, { name: "operations/1", metadata: { name: EXECUTION } }]];
  expect(await runs().start("extract", "j1", { JOB_ID: "j1" })).toBe(EXECUTION);
  expect(calls[0]).toMatchObject({
    method: "POST",
    url: `/v2/${JOB}:run`,
    headers: { authorization: "Bearer token" },
    input: { overrides: { taskCount: 1, containerOverrides: [{ env: [{ name: "JOB_ID", value: "j1" }, { name: "RUN_SUBJECT", value: "j1" }] }] } },
  });
});

test("a start with a fresh token takes no more calls than the launcher plans for", async () => {
  answers = [[200, { access_token: "t", expires_in: 3599 }], [200, { metadata: { name: EXECUTION } }]];
  await new CloudRunRuns({ extract: JOB }, serviceAccountToken(origin), origin).start("extract", "j1", {});
  expect(calls).toHaveLength(CALLS_PER_START);
});

test("a refusal does not repeat the environment", async () => {
  answers = [[403, { error: { status: "PERMISSION_DENIED", message: "GRANT" } }]];
  await expect(runs().start("extract", "j1", { INTERNAL_API_SECRET: "GRANT" })).rejects.toThrow(/^Cloud Run: starting an execution failed \(403 PERMISSION_DENIED\)$/);
});

test("lists the runs that go on, up to the age no run reaches", async () => {
  const execution = (name: string, createTime: Date, more: object = {}) => ({
    name, createTime: createTime.toISOString(), template: { containers: [{ env: [{ name: "RUN_SUBJECT", value: name }] }] }, ...more,
  });
  const recent = new Date(Date.now() - 60_000);
  const old = new Date(Date.now() - 27 * 60 * 60 * 1000);
  answers = [
    [200, { executions: [execution("e1", recent), execution("e2", recent, { completionTime: recent.toISOString() })], nextPageToken: "p 2" }],
    [200, { executions: [execution("e3", recent), execution("e4", old, { completionTime: old.toISOString() })], nextPageToken: "p3" }],
  ];
  expect(await runs().active("extract")).toEqual(["e1", "e3"].map((name) => ({ id: name, subject: name, createdAt: recent.getTime() })));
  expect(calls.map(({ url }) => url)).toEqual([`/v2/${JOB}/executions?pageSize=100`, `/v2/${JOB}/executions?pageSize=100&pageToken=p+2`]);
});

test.each([
  [{}, null],
  [{ completionTime: "2026-01-01T00:00:00Z", succeededCount: 1 }, 0],
  [{ completionTime: "2026-01-01T00:00:00Z" }, 1],
])("the status of an execution %o is %s", async (state, expected) => {
  answers = [[200, { name: EXECUTION, createTime: "2026-01-01T00:00:00.123456Z", ...state }]];
  expect(await runs().exitStatus(EXECUTION)).toBe(expected);
});

test.each<[string, [number, unknown], boolean]>([
  ["has ended", [200, { name: EXECUTION, createTime: "2026-01-01T00:00:00Z", completionTime: "2026-01-01T00:01:00Z" }], true],
  ["is gone", [404, { error: { status: "NOT_FOUND" } }], true],
  ["goes on", [200, { name: EXECUTION, createTime: "2026-01-01T00:00:00Z" }], false],
])("stopping an execution that %s", async (_, state, done) => {
  answers = [[400, { error: { status: "FAILED_PRECONDITION" } }], state];
  const stopped = runs().stop(EXECUTION);
  await (done ? expect(stopped).resolves.toBeUndefined() : expect(stopped).rejects.toThrow("cancelling an execution"));
});

test.each(["extractor", `${JOB}/executions/x`, `${JOB}:run`, "projects/../locations/x/jobs/y"])("the job name %s is refused", (name) => {
  expect(() => parseCloudRunJobs({ CLOUD_RUN_EXTRACTOR_JOB: name })).toThrow("CLOUD_RUN_EXTRACTOR_JOB");
});

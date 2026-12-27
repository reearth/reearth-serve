import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CALLS_PER_START } from "../container/cloud-launcher";
import { SecretKey } from "../s3/config";
import { taskRoleCredentials } from "./credentials";
import { EcsRuns, type EcsConfig } from "./ecs";
import { parseEcsConfig } from "./launcher";

const SETTINGS = {
  AWS_REGION: "eu-west-1",
  ECS_CLUSTER: "serve",
  ECS_SUBNETS: "subnet-0a1,subnet-0b2",
  ECS_SECURITY_GROUPS: "sg-0c3",
  ECS_EXTRACTOR_TASK_DEFINITION: "serve-extractor",
};
const TASK = "arn:aws:ecs:eu-west-1:111122223333:task/serve/abc";

type Call = { url?: string; headers: IncomingHttpHeaders; input: Record<string, unknown> };
let server: Server;
let origin: string;
let calls: Call[];
/** By the last part of `X-Amz-Target`, or by path. */
let answers: Record<string, [number, unknown]>;

beforeEach(async () => {
  calls = [];
  answers = {};
  server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push({ url: req.url, headers: req.headers, input: text ? JSON.parse(text) : {} });
    const target = String(req.headers["x-amz-target"] ?? "").split(".").at(-1);
    const [status, body] = answers[target || (req.url ?? "")] ?? [500, {}];
    res.writeHead(status).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => server.close());

const credentials = async () => ({ accessKeyId: "AKID", secretAccessKey: new SecretKey("secret"), sessionToken: new SecretKey("token") });
const ecs = (settings = {}) => new EcsRuns(parseEcsConfig({ ...SETTINGS, ...settings }), credentials, origin);

describe("the credentials of the task role", () => {
  test("come from the agent, and are asked for once", async () => {
    answers["/v2/credentials/x"] = [200, { AccessKeyId: "AKID", SecretAccessKey: "s", Token: "t", Expiration: new Date(Date.now() + 3_600_000).toISOString(), RoleArn: "r" }];
    const get = taskRoleCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x" }, origin);
    await get();
    const { accessKeyId, secretAccessKey, sessionToken } = await get();
    expect([accessKeyId, secretAccessKey.reveal(), sessionToken?.reveal()]).toEqual(["AKID", "s", "t"]);
    expect(calls).toHaveLength(1);
  });

  test.each([undefined, "", "@evil.example/x", "http://evil.example"])("are refused without a path of the agent (%s)", (path) => {
    expect(() => taskRoleCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: path })).toThrow(/AWS_CONTAINER_CREDENTIALS_RELATIVE_URI/);
  });
});

describe("EcsRuns", () => {
  test("starts one private Fargate task with the environment of the run", async () => {
    answers.RunTask = [200, { tasks: [{ taskArn: TASK, lastStatus: "PROVISIONING" }], failures: [] }];
    expect(await ecs().start("extract", "j1", { JOB_ID: "j1" })).toBe(TASK);
    expect(calls[0].input).toEqual({
      cluster: "serve",
      taskDefinition: "serve-extractor",
      launchType: "FARGATE",
      count: 1,
      startedBy: "j1",
      networkConfiguration: { awsvpcConfiguration: { subnets: ["subnet-0a1", "subnet-0b2"], securityGroups: ["sg-0c3"], assignPublicIp: "DISABLED" } },
      overrides: { containerOverrides: [{ name: "job", environment: [{ name: "JOB_ID", value: "j1" }] }] },
    });
    expect(calls[0].headers.authorization).toMatch(/Credential=AKID\/\d{8}\/eu-west-1\/ecs\/aws4_request/);
    expect(calls[0].headers["x-amz-security-token"]).toBe("token");
  });

  test("a start with fresh credentials takes no more calls than the launcher plans for", async () => {
    answers["/v2/credentials/x"] = [200, { AccessKeyId: "AKID", SecretAccessKey: "s", Token: "t", Expiration: new Date(Date.now() + 3_600_000).toISOString() }];
    answers.RunTask = [200, { tasks: [{ taskArn: TASK, lastStatus: "PROVISIONING" }] }];
    await new EcsRuns(parseEcsConfig(SETTINGS), taskRoleCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x" }, origin), origin).start("extract", "j1", {});
    expect(calls).toHaveLength(CALLS_PER_START);
  });

  test("a task that ECS has no room for is a failure that says why", async () => {
    answers.RunTask = [200, { tasks: [], failures: [{ reason: "Capacity is unavailable at this time" }] }];
    await expect(ecs().start("extract", "j1", {})).rejects.toThrow("ECS started no task: Capacity is unavailable at this time");
    await expect(ecs().start("thumbnail", "a1", {})).rejects.toThrow("no task definition for thumbnail");
    await expect(ecs().start("extract", "j1", { ARCHIVE_FILENAME: "x".repeat(8192) })).rejects.toThrow("too long");
  });

  test("a refusal does not repeat the environment", async () => {
    answers.RunTask = [400, { __type: "com.amazonaws#AccessDeniedException", message: "GRANT" }];
    await expect(ecs().start("extract", "j1", { INTERNAL_API_SECRET: "GRANT" })).rejects.toThrow(/^ecs:RunTask failed \(400 AccessDeniedException\)$/);
  });

  test("lists the runs that go on", async () => {
    answers.ListTasks = [200, { taskArns: [TASK, `${TASK}2`] }];
    answers.DescribeTasks = [200, { tasks: [
      { taskArn: TASK, startedBy: "j1", lastStatus: "RUNNING", createdAt: 1_700_000_000.5 },
      { taskArn: `${TASK}2`, startedBy: "j2", lastStatus: "STOPPED", createdAt: 1_700_000_000 },
    ] }];
    expect(await ecs().active("extract")).toEqual([{ id: TASK, subject: "j1", createdAt: 1_700_000_000_500 }]);
  });

  test.each([
    ["RUNNING", undefined, null],
    ["STOPPED", 0, 0],
    ["STOPPED", 137, 137],
    ["STOPPED", undefined, -1],
  ])("a %s task with exit code %s has the status %s", async (lastStatus, exitCode, expected) => {
    answers.DescribeTasks = [200, { tasks: [{ taskArn: TASK, lastStatus, containers: [{ name: "job", exitCode }] }] }];
    expect(await ecs().exitStatus(TASK)).toBe(expected);
  });

  test.each([
    ["has ended", [{ taskArn: TASK, lastStatus: "STOPPED" }], true],
    ["is gone", [], true],
    ["goes on", [{ taskArn: TASK, lastStatus: "RUNNING" }], false],
  ])("stopping a task that %s", async (_, tasks, done) => {
    answers.StopTask = [400, { __type: "InvalidParameterException" }];
    answers.DescribeTasks = [200, { tasks }];
    const stopped = ecs().stop(TASK);
    await (done ? expect(stopped).resolves.toBeUndefined() : expect(stopped).rejects.toThrow("StopTask"));
  });

  test("a task that ECS does not list yet is starting, and one it never started is lost", async () => {
    answers.RunTask = [200, { tasks: [{ taskArn: TASK, lastStatus: "PROVISIONING" }] }];
    answers.DescribeTasks = [200, { tasks: [], failures: [{ reason: "MISSING" }] }];
    const service = ecs({ ECS_THUMBNAIL_TASK_DEFINITION: "serve-thumbnail" });
    await service.start("thumbnail", "a1", {});
    expect(await service.exitStatus(TASK)).toBeNull();
    await expect(service.exitStatus(`${TASK}2`)).rejects.toThrow("no longer knows");
  });

  test("starting a task forgets those whose first minute is over, and no others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      answers.DescribeTasks = [200, { tasks: [] }];
      const service = ecs({ ECS_THUMBNAIL_TASK_DEFINITION: "serve-thumbnail" });
      const start = async (id: string) => {
        answers.RunTask = [200, { tasks: [{ taskArn: id, lastStatus: "PROVISIONING" }] }];
        await service.start("thumbnail", id, {});
      };
      const began = Date.now();
      await start("t1");
      vi.setSystemTime(began + 30_000);
      await start("t2");
      vi.setSystemTime(began + 60_000);
      await start("t3");
      expect(await service.exitStatus("t2")).toBeNull();

      // At this time t1 would still count as starting if it were known.
      vi.setSystemTime(began + 59_000);
      await expect(service.exitStatus("t1")).rejects.toThrow("no longer knows");
    } finally {
      vi.useRealTimers();
    }
  });
});

test.each([
  ["AWS_REGION", "eu-west-1.evil.example"],
  ["ECS_SUBNETS", "subnet-1, subnet-2"],
  ["ECS_SECURITY_GROUPS", "default"],
  ["ECS_EXTRACTOR_TASK_DEFINITION", "serve-extractor:3"],
  ["ECS_CLUSTER", ""],
])("%s=%s is refused", (name, value) => {
  expect(() => parseEcsConfig({ ...SETTINGS, [name]: value })).toThrow(name);
});

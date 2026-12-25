import { expect, test } from "vitest";
import { judgeReport, type Verdict } from "./last-run";
import type { Job } from "./model";

type Report = "running" | "completed" | "failed";
const job = (status: Job["status"], lastRun?: Job["lastRun"]): Job =>
  ({ id: "j1", assetId: "a1", type: "archive-extraction", status, createdAt: 1, updatedAt: 1, lastRun });

const EARLIER = 50, CURRENT = 100, LATER = 150;
const silent = { startedAt: CURRENT };
const ended = { startedAt: CURRENT, endedAt: 1 };

test.each<[string, Job, number | null, Record<Report, Verdict>]>([
  ["the first report of a job", job("pending"), CURRENT, { running: "accept", completed: "accept", failed: "accept" }],
  ["the current run", job("running", silent), CURRENT, { running: "accept", completed: "accept", failed: "accept" }],
  ["a later run", job("running", silent), LATER, { running: "accept", completed: "accept", failed: "accept" }],
  ["a run that was replaced", job("running", silent), EARLIER, { running: "refuse", completed: "refuse", failed: "refuse" }],
  ["a run that completed the job", job("completed", ended), CURRENT, { running: "refuse", completed: "repeat", failed: "refuse" }],
  ["a later run of a completed job", job("completed", ended), LATER, { running: "refuse", completed: "repeat", failed: "refuse" }],
  ["a run that failed the job", job("failed", ended), CURRENT, { running: "refuse", completed: "refuse", failed: "repeat" }],
  ["that run once the job is queued again", job("pending", ended), CURRENT, { running: "refuse", completed: "refuse", failed: "refuse" }],
  ["a later run of a failed job", job("failed", ended), LATER, { running: "accept", completed: "accept", failed: "accept" }],
  ["a silent run that Serve gave up on", job("failed", silent), CURRENT, { running: "refuse", completed: "accept", failed: "accept" }],
  ["the same, stored before runs were recorded", job("failed"), CURRENT, { running: "refuse", completed: "accept", failed: "accept" }],
  ["the shared secret on a running job", job("running", silent), null, { running: "accept", completed: "accept", failed: "accept" }],
  ["the shared secret on a failed job", job("failed", ended), null, { running: "refuse", completed: "accept", failed: "repeat" }],
  ["the shared secret on a completed job", job("completed"), null, { running: "refuse", completed: "repeat", failed: "refuse" }],
])("%s", (_, job, startedAt, expected) => {
  const statuses: Report[] = ["running", "completed", "failed"];
  expect(Object.fromEntries(statuses.map((status) => [status, judgeReport(job, status, startedAt)]))).toEqual(expected);
});

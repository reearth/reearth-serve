import { expect, test } from "vitest";
import type { Job } from "../../core/job/model";
import type { JobStore } from "../../core/job/repository";
import { phaseOf, type JobPhase } from "./runs";

const MINUTE = 60_000;

test.each<[string, Partial<Job> | null, JobPhase]>([
  ["was deleted", null, "over"],
  ["runs", { status: "running" }, "running"],
  ["waits for a container", { status: "pending", completedAt: 1 }, "pending"],
  ["ended a minute ago", { status: "completed", completedAt: 9 * MINUTE }, "running"],
  ["ended three minutes ago", { status: "failed", completedAt: 7 * MINUTE }, "over"],
])("the container of a job that %s", async (_, job, phase) => {
  const jobs = { find: async () => job } as Partial<JobStore> as JobStore;
  expect(await phaseOf(jobs, "j1", 10 * MINUTE)).toBe(phase);
});

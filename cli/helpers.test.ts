import { expect, test } from "vitest";
import { formatJob, parseDuration } from "./helpers";

test("formatJob prints the failure class when the job has one", () => {
  const job = { id: "j1", assetId: "a1", type: "archive-extraction", status: "failed", createdAt: 0, updatedAt: 0 } as const;
  expect(formatJob({ ...job, failureClass: "slower-reads" })).toContain("Failure class: slower-reads");
  expect(formatJob(job)).not.toContain("Failure class");
});

test("formatJob says whether the server starts a failed job again, when the server says so", () => {
  const job = { id: "j1", assetId: "a1", type: "archive-extraction", status: "failed", createdAt: 0, updatedAt: 0 } as const;
  expect(formatJob({ ...job, willRetry: true })).toContain("Restart:   the server will start it again by itself");
  expect(formatJob({ ...job, willRetry: false })).toContain("Restart:   the server does not promise to start it again by itself");
  expect(formatJob(job)).not.toContain("Restart:");
});

test("formatJob says when a completed job left files out", () => {
  const job = { id: "j1", assetId: "a1", type: "archive-extraction", status: "completed", createdAt: 0, updatedAt: 0, totalFiles: 5, fileCount: 3 } as const;
  expect(formatJob({ ...job, failedFiles: 2 })).toContain("Status:    completed, without 2 of 5 files\n");
  expect(formatJob({ ...job, error: "2 of 5 entries failed to extract; first: a.txt" })).toContain("Status:    completed, without 2 of 5 files\n");
  expect(formatJob({ ...job, error: "phase A (list entries): timeout" })).toContain("Status:    completed\n");
  expect(formatJob(job)).toContain("Status:    completed\n");
});

test("parseDuration reads seconds and the s, m, h and d units", () => {
  expect(parseDuration("90", "--expires")).toBe(90);
  expect(parseDuration("90s", "--expires")).toBe(90);
  expect(parseDuration("30m", "--expires")).toBe(1800);
  expect(parseDuration("24h", "--expires")).toBe(86_400);
  expect(parseDuration("7d", "--expires")).toBe(604_800);
  for (const bad of ["", "1.5h", "h", "-1", "2w"]) expect(() => parseDuration(bad, "--expires")).toThrow(/--expires/);
});

import type { StoredJob } from "../../shared/api";

export type Job = StoredJob;
export type JobType = Job["type"];

export interface FileEntry {
  path: string;
  size: number;
  contentType: string;
  contentEncoding?: string;
}

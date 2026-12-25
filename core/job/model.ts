// Re-export shared API types
export type { Job } from "../../shared/api";
import type { Job } from "../../shared/api";

// Worker-only types

export type JobType = Job["type"];

export interface FileEntry {
  path: string;
  size: number;
  contentType: string;
  contentEncoding?: string;
}

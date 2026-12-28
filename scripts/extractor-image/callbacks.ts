import http from "node:http";
import { grantForCallback } from "../../core/container/grant";
import type { ArchiveExtractorParams } from "../../core/container/port";
import type { Job } from "../../core/job/model";

export interface StatusCall {
  jobId: string;
  authorized: boolean;
  body: {
    status: string; fileCount?: number; totalFiles?: number; failedFiles?: number; error?: string; permanent?: boolean;
    container?: { index: string; pack?: string; entryCount: number; rootPrefix: string; format: string };
  };
}

/**
 * Takes the extractor's calls in place of Serve. A call needs the grant of its
 * own run. Serve also takes the shared secret, which no container may hold, so
 * here it is refused.
 */
export function callbackServer(secret: string) {
  const jobs = new Map<string, Job>();
  const calls: StatusCall[] = [];
  /** Refused requests other than status calls. */
  const unknownRequests: string[] = [];

  const isAuthorized = async ({ headers, method = "", url = "" }: http.IncomingMessage): Promise<boolean> => {
    const token = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
    if (!token) return false;
    return (await grantForCallback({ secret, jobs: { find: async (id) => jobs.get(id) ?? null } }, token, method, url)) !== null;
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const authorized = await isAuthorized(req);
    const status = /^\/api\/internal\/jobs\/([^/]+)\/status$/.exec(req.url ?? "");
    if (req.method === "POST" && status) calls.push({ jobId: status[1], authorized, body: JSON.parse(Buffer.concat(chunks).toString()) });
    else if (!authorized) unknownRequests.push(`${req.method} ${req.url}`);
    res.writeHead(authorized ? 200 : 401, { "Content-Type": "application/json" }).end("{}");
  });

  return {
    server, calls, unknownRequests,
    /** Adds the job that the extractor is started for. */
    addJob({ jobId, assetId }: Pick<ArchiveExtractorParams, "jobId" | "assetId">) {
      const now = Date.now();
      jobs.set(jobId, { id: jobId, assetId, type: "archive-extraction", status: "running", createdAt: now, updatedAt: now });
    },
  };
}

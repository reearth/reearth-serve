import http from "node:http";
import { z } from "zod";
import type { DockerHost } from "./config";

/** Docker 25, the oldest release that Docker 29 still speaks. */
const API = "/v1.44";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

const summarySchema = z.object({
  Id: z.string(),
  Names: z.array(z.string()),
  State: z.string(),
  Status: z.string(),
  /** Unix seconds. */
  Created: z.number(),
  Labels: z.record(z.string(), z.string()),
});
export type ContainerSummary = z.infer<typeof summarySchema>;

const networkSchema = z.object({
  Name: z.string(),
  Internal: z.boolean(),
  EnableIPv6: z.boolean().optional(),
  Options: z.record(z.string(), z.string()).nullish(),
  IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string() })).nullish() }).nullish(),
});
export type Network = z.infer<typeof networkSchema>;
const createdSchema = z.object({ Id: z.string() });
const waitSchema = z.object({ StatusCode: z.number() });
const errorSchema = z.object({ message: z.string() });

export class DockerError extends Error {
  /** Null when the daemon did not answer. */
  readonly status: number | null;

  constructor(operation: string, status: number | null, reason: string) {
    super(`docker ${operation} failed (${status ?? "no answer"}): ${reason}`);
    this.name = "DockerError";
    this.status = status;
  }
}

/** The daemon, or the container that was waited for, took too long. */
export class DockerTimeout extends DockerError {
  constructor(operation: string) {
    super(operation, null, "timed out");
  }
}

type Answer = { status: number; body: Buffer };
type Call = {
  operation: string;
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** Statuses besides 2xx that the caller handles. */
  accept?: readonly number[];
  timeoutMs?: number;
};

/** The few calls of the Docker Engine API that starting and removing a container takes. */
export class DockerEngine {
  readonly #host: DockerHost;

  constructor(host: DockerHost) {
    this.#host = host;
  }

  /** Null when there is no such network. */
  async network(name: string): Promise<Network | null> {
    const answer = await this.#call({ operation: "network inspect", method: "GET", path: `/networks/${encodeURIComponent(name)}`, accept: [404] });
    return answer.status === 404 ? null : parse(networkSchema, answer);
  }

  /** Every container that has all the labels, stopped ones included. */
  async list(labels: readonly string[]): Promise<ContainerSummary[]> {
    const query = { all: "true", filters: JSON.stringify({ label: labels }) };
    return parse(z.array(summarySchema), await this.#call({ operation: "list", method: "GET", path: "/containers/json", query }));
  }

  /** The new container's ID, or null when the name is taken. */
  async create(name: string, spec: object): Promise<string | null> {
    const answer = await this.#call({ operation: "create", method: "POST", path: "/containers/create", query: { name }, body: spec, accept: [409] });
    return answer.status === 409 ? null : parse(createdSchema, answer).Id;
  }

  /** Starting a container that runs already is not an error. */
  async start(id: string): Promise<void> {
    await this.#call({ operation: "start", method: "POST", path: `/containers/${id}/start`, accept: [304] });
  }

  /** Waits for the container to end and returns its exit status. */
  async wait(id: string, timeoutMs: number): Promise<number> {
    return parse(waitSchema, await this.#call({ operation: "wait", method: "POST", path: `/containers/${id}/wait`, timeoutMs })).StatusCode;
  }

  /** The last lines a container wrote. */
  async logTail(id: string, lines: number): Promise<string> {
    const query = { stdout: "true", stderr: "true", tail: String(lines) };
    const { body } = await this.#call({ operation: "logs", method: "GET", path: `/containers/${id}/logs`, query });
    return joinFrames(body);
  }

  /** Kills the container if it runs. One that is gone, or going, is not an error. */
  async remove(id: string): Promise<void> {
    await this.#call({ operation: "remove", method: "DELETE", path: `/containers/${id}`, query: { force: "true", v: "true" }, accept: [404, 409] });
  }

  async #call(call: Call): Promise<Answer> {
    const answer = await this.#exchange(call);
    if ((answer.status >= 200 && answer.status < 300) || call.accept?.includes(answer.status)) return answer;
    let reason = "no reason given";
    try {
      reason = errorSchema.parse(JSON.parse(answer.body.toString("utf8"))).message;
    } catch {
      // Something other than Docker answered, and its page helps nobody.
    }
    throw new DockerError(call.operation, answer.status, reason);
  }

  #exchange({ operation, method, path, query, body, timeoutMs = REQUEST_TIMEOUT_MS }: Call): Promise<Answer> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const fail = (reason: string) => reject(new DockerError(operation, null, reason));
      const request = http.request({
        ...this.#host,
        method,
        path: `${API}${path}${query ? `?${new URLSearchParams(query)}` : ""}`,
        headers: { Host: "docker", ...(payload && { "Content-Type": "application/json", "Content-Length": payload.byteLength }) },
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      });
      request.on("response", (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if ((size += chunk.byteLength) > MAX_ANSWER_BYTES) request.destroy(new Error("the answer is too large"));
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
        response.on("error", (e) => fail(e.message));
      });
      request.on("error", (e: NodeJS.ErrnoException) => (e.code === "ABORT_ERR" ? reject(new DockerTimeout(operation)) : fail(e.code ?? e.message)));
      request.end(payload);
    });
  }
}

function parse<T>(schema: z.ZodType<T>, { body }: Answer): T {
  return schema.parse(JSON.parse(body.toString("utf8")));
}

/** Without a terminal, Docker sends output in frames: a stream number, three zeros, a length and the text. */
function joinFrames(body: Buffer): string {
  const texts: string[] = [];
  for (let at = 0; at + 8 <= body.length; ) {
    const end = at + 8 + body.readUInt32BE(at + 4);
    texts.push(body.toString("utf8", at + 8, end));
    at = end;
  }
  return texts.join("");
}

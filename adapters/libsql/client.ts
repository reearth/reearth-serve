/**
 * `SqlClient` over Hrana on HTTP (ADR-012 §3), for a self-hosted sqld or any
 * other server that speaks the protocol.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { createClient, LibsqlError, type Client, type ResultSet } from "@libsql/client/http";
import type { SqlClient, SqlResult, SqlStatement, SqlValue } from "../../core/sql/port";
import type { LibsqlConfig } from "./config";

const STATEMENT_TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [100, 500];

/** The database could not be asked, or refused to be. Nothing was written. */
export class DatabaseUnavailable extends Error {
  constructor(reason: string) {
    super(`the database is unavailable (${reason}); nothing was written`);
    this.name = "DatabaseUnavailable";
  }
}

/**
 * A write was sent and no usable answer came back, so it may have been applied.
 * It is never repeated here: only the caller knows whether that is safe.
 */
export class WriteOutcomeUnknown extends Error {
  constructor(reason: string) {
    super(`the database did not confirm a write (${reason}); it may or may not have been applied`);
    this.name = "WriteOutcomeUnknown";
  }
}

/** A request without a usable response. `executed` is what is known about its statements. */
class TransportFailure extends Error {
  constructor(readonly reason: string, readonly executed: "no" | "maybe", readonly retryable: boolean) {
    super(reason);
  }
}

// Failures from before a connection exists, so the server saw no request.
const NOT_CONNECTED = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

export class LibsqlClient implements SqlClient {
  readonly #client: Client;

  constructor(config: LibsqlConfig, timeoutMs = STATEMENT_TIMEOUT_MS) {
    this.#client = createClient({
      url: config.origin,
      authToken: config.authToken?.reveal(),
      fetch: (request: Request) => send(request, timeoutMs),
    });
  }

  async execute(sql: string, args: SqlValue[] = []): Promise<SqlResult> {
    return toResult(await attempt(isRead(sql), () => this.#client.execute({ sql, args })));
  }

  async batch(statements: SqlStatement[]): Promise<SqlResult[]> {
    if (statements.length === 0) return [];
    const reads = statements.every(({ sql }) => isRead(sql));
    // "write" takes the lock at BEGIN. A deferred transaction that reads first
    // would fail with SQLITE_BUSY when another writer commits in between.
    const results = await attempt(reads, () => this.#client.batch(statements, reads ? "deferred" : "write"));
    return results.map(toResult);
  }
}

/** `WITH` is left out because it can start a write. */
function isRead(sql: string): boolean {
  return /^\s*(?:SELECT|VALUES)\b/i.test(sql);
}

/** Repeats `run` only where that cannot apply a write twice. */
async function attempt<T>(reads: boolean, run: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await run();
    } catch (e) {
      const failure = transportFailure(e);
      if (!failure) throw e;
      const harmless = reads || failure.executed === "no";
      if (!harmless) throw new WriteOutcomeUnknown(failure.reason);
      if (!failure.retryable || tries === RETRY_DELAYS_MS.length) throw new DatabaseUnavailable(failure.reason);
      await sleep(RETRY_DELAYS_MS[tries]);
    }
  }
}

/** Null when the server ran the statement and reported an error, or the arguments were refused here. */
function transportFailure(e: unknown): TransportFailure | null {
  if (e instanceof TransportFailure) return e;
  if (e instanceof LibsqlError) {
    if (e.code === "SQLITE_BUSY") return new TransportFailure("SQLITE_BUSY", "no", true);
    if (e.code !== "HRANA_PROTO_ERROR") return null;
  } else if (!(e instanceof SyntaxError)) {
    return null;
  }
  return new TransportFailure("unreadable answer", "maybe", false);
}

/** What a proxy answers when it stopped waiting, for the request or for the server behind it. */
const PROXY_GAVE_UP = new Set([408, 499]);

/**
 * Reads the whole body, so that a connection lost halfway fails here. A
 * redirect is refused: following one would send the statements elsewhere.
 */
async function send(request: Request, timeoutMs: number): Promise<Response> {
  let response: Response;
  let body: ArrayBuffer;
  try {
    response = await fetch(request, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    body = await response.arrayBuffer();
  } catch (e) {
    const reason = failureReason(e, timeoutMs);
    throw new TransportFailure(reason, NOT_CONNECTED.has(reason) ? "no" : "maybe", true);
  }
  if (!response.ok) {
    const { status } = response;
    const mayHaveRun = status >= 500 || PROXY_GAVE_UP.has(status);
    throw new TransportFailure(`HTTP ${status}`, mayHaveRun ? "maybe" : "no", status === 429 || mayHaveRun);
  }
  return new Response(body, { status: response.status, headers: response.headers });
}

function failureReason(e: unknown, timeoutMs: number): string {
  if (!(e instanceof Error)) return "request failed";
  if (e.name === "TimeoutError") return `no answer within ${timeoutMs} ms`;
  const { cause } = e;
  return cause instanceof Error && "code" in cause ? String(cause.code) : "request failed";
}

function toResult({ columns, rows, rowsAffected }: ResultSet): SqlResult {
  return {
    rows: rows.map((row) =>
      Object.fromEntries(columns.map((column, i) => {
        const value = row[i];
        return [column, value instanceof ArrayBuffer ? new Uint8Array(value) : value];
      })),
    ),
    rowsAffected,
  };
}

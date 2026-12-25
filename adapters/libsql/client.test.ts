import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { SecretKey } from "../s3/config";
import { DatabaseUnavailable, LibsqlClient, WriteOutcomeUnknown } from "./client";

const TOKEN = "test-token";
const READ = "SELECT 1 AS one";
const WRITE = "INSERT INTO t VALUES (1)";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A server that answers its first requests with `answers`, in order, and the rest with `ONE_ROW`. */
async function against(answers: RequestListener[], timeoutMs?: number) {
  let requests = 0;
  const server = createServer((req, res) => {
    const answer = answers[requests++] ?? ONE_ROW;
    req.resume().on("end", () => answer(req, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new LibsqlClient({ origin, authToken: new SecretKey(TOKEN) }, timeoutMs);
  return { client, origin, requests: () => requests };
}

const json = (body: unknown, status = 200): RequestListener => (_req, res) => {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
};
const pipeline = (...results: unknown[]) =>
  json({ baton: null, base_url: null, results: [...results, { type: "ok", response: { type: "close" } }] });
const ONE_ROW = pipeline({
  type: "ok",
  response: {
    type: "execute",
    result: { cols: [{ name: "one" }], rows: [[{ type: "integer", value: "1" }]], affected_row_count: 0, last_insert_rowid: null },
  },
});
const sqlError = (code: string) => pipeline({ type: "error", error: { message: `SQLite error: ${code}`, code } });
const hangUp: RequestListener = (req) => req.socket.destroy();
const hangUpHalfway: RequestListener = (req, res) => {
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
  res.write('{"baton":null', () => req.socket.destroy());
};
const silence: RequestListener = () => {};
const notHrana: RequestListener = (_req, res) => void res.writeHead(200).end("<html>");

describe("LibsqlClient when the server fails", () => {
  test.each([
    ["hangs up", hangUp],
    ["hangs up halfway through the answer", hangUpHalfway],
    ["answers 502", json({}, 502)],
    ["answers 408", json({}, 408)],
    ["answers 499", json({}, 499)],
    ["is busy", sqlError("SQLITE_BUSY")],
    ["is over its limit", json({}, 429)],
  ])("a read is repeated when the server %s", async (_name, failure) => {
    const { client, requests } = await against([failure, failure]);
    expect((await client.execute(READ)).rows).toEqual([{ one: 1 }]);
    expect(requests()).toBe(3);
  });

  test.each([
    ["hangs up", hangUp],
    ["hangs up halfway through the answer", hangUpHalfway],
    ["answers 502", json({}, 502)],
    ["answers 408", json({}, 408)],
    ["answers 499", json({}, 499)],
    ["answers something else", notHrana],
    ["does not answer in time", silence],
  ])("a write is sent once and reported as unknown when the server %s", async (_name, failure) => {
    for (const write of [
      (client: LibsqlClient) => client.execute(WRITE),
      (client: LibsqlClient) => client.execute(`WITH x AS (SELECT 1) ${WRITE}`),
      (client: LibsqlClient) => client.batch([{ sql: READ }, { sql: WRITE }]),
    ]) {
      const { client, requests } = await against([failure], 200);
      await expect(write(client)).rejects.toThrow(WriteOutcomeUnknown);
      expect(requests()).toBe(1);
    }
  });

  test.each([
    ["is busy", sqlError("SQLITE_BUSY")],
    ["is over its limit", json({}, 429)],
  ])("a write that did not run is repeated when the server %s", async (_name, failure) => {
    const { client, requests } = await against([failure]);
    await client.execute(WRITE);
    expect(requests()).toBe(2);
  });

  test("a refused request is not repeated", async () => {
    const { client, requests } = await against([json({ message: "bad token" }, 401)]);
    await expect(client.execute(WRITE)).rejects.toThrow(DatabaseUnavailable);
    expect(requests()).toBe(1);
  });

  test("a redirect is not followed", async () => {
    const elsewhere = await against([]);
    const { client } = await against([(_req, res) => void res.writeHead(307, { Location: elsewhere.origin }).end()]);
    await expect(client.execute(WRITE)).rejects.toThrow("HTTP 307");
    expect(elsewhere.requests()).toBe(0);
  });

  test("a SQL error is passed on and not repeated", async () => {
    const { client, requests } = await against([sqlError("SQLITE_CONSTRAINT")]);
    await expect(client.execute(READ)).rejects.toThrow("SQLITE_CONSTRAINT");
    expect(requests()).toBe(1);
  });

  test("with nothing listening, a write is known not to have run", async () => {
    const { client } = await against([]);
    await new Promise((resolve) => servers.pop()?.close(resolve));
    await expect(client.execute(WRITE)).rejects.toThrow(DatabaseUnavailable);
  });

  test("the token is in no error and does not show when the client is logged", async () => {
    const echo: RequestListener = (req, res) => json({ message: req.headers.authorization }, 401)(req, res);
    for (const failure of [echo, hangUp, sqlError("SQLITE_ERROR"), notHrana]) {
      const { client } = await against([failure]);
      const error = await client.execute(WRITE).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(inspect([error, client], { depth: 10, showHidden: true })).not.toContain(TOKEN);
    }
  });
});

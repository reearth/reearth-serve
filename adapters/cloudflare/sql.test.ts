import { expect, test } from "vitest";
import { RequestTimes, within } from "../../core/request-log/times";
import { D1SqlClient } from "./sql";

const answer = { results: [], meta: { changes: 0, served_by_region: "APAC" } };
const statement = { bind: () => statement, all: async () => answer };
const client = new D1SqlClient({ prepare: () => statement, batch: async () => [answer] } as unknown as D1Database);

test.each<[string, () => Promise<unknown>]>([
  ["a statement", () => client.execute("SELECT 1")],
  ["a batch", () => client.batch([{ sql: "SELECT 1" }])],
])("%s tells the request which region the database is in", async (_name, call) => {
  const times = new RequestTimes();
  await within(times, call);
  expect(times.soFar().dbRegion).toBe("APAC");
  await expect(call()).resolves.toBeDefined();
});

import { expect, test } from "vitest";
import { RequestTimes, within } from "../../core/request-log/times";
import { D1SqlClient } from "./sql";

function clientIn(region: string | undefined) {
  const answer = { results: [], meta: { changes: 0, served_by_region: region } };
  const statement = { bind: () => statement, all: async () => answer };
  return new D1SqlClient({ prepare: () => statement, batch: async () => [answer] } as unknown as D1Database);
}
const client = clientIn("APAC");

test.each<[string, () => Promise<unknown>]>([
  ["a statement", () => client.execute("SELECT 1")],
  ["a batch", () => client.batch([{ sql: "SELECT 1" }])],
])("%s tells the request which region the database is in", async (_name, call) => {
  const times = new RequestTimes();
  await within(times, call);
  expect(times.soFar().dbRegion).toBe("APAC");
  await expect(call()).resolves.toBeDefined();
});

test("requests at the same time each have the region of their own answer", async () => {
  const regions = await Promise.all(["APAC", "WEUR", undefined].map(async (region) => {
    const times = new RequestTimes();
    await within(times, () => clientIn(region).execute("SELECT 1"));
    return times.soFar().dbRegion;
  }));
  expect(regions).toEqual(["APAC", "WEUR", undefined]);
});

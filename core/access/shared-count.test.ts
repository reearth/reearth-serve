/** Wrong passwords on every address of an asset use up the same limits (ADR-013 B7). */
import { expect, test } from "vitest";
import { ASSET_ID, protect, VERSION_ID } from "../../adapters/memory/fixture";
import { siteFixture, SUFFIX } from "../../adapters/memory/site-fixture";
import { ATTEMPTS_PER_ASSET, RATE_LIMIT_PER_IP } from "./ratelimit";

const ADDRESSES = [
  `/files/${ASSET_ID}`,
  `/files/${VERSION_ID}`,
  `http://${ASSET_ID}${SUFFIX}`,
  `http://flood-map${SUFFIX}`,
];
const addressOf = (i: number) => ADDRESSES[i % ADDRESSES.length];
const RIGHT = "the right password";

async function setup() {
  const { app, auth, metadata } = await siteFixture();
  const claimed = await app.request(`/api/v1/assets/${ASSET_ID}/hosts`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ hostname: "flood-map" }),
  });
  expect(claimed.status).toBe(201);
  await protect(metadata, ASSET_ID, RIGHT);

  const send = async (address: string, path: string, ip: string, headers: Record<string, string>, body?: string) => {
    const host = address.startsWith("http") ? { Host: new URL(address).host } : undefined;
    const init = { method: body === undefined ? "GET" : "POST", headers: { ...headers, "CF-Connecting-IP": ip, ...host }, body };
    return (await app.request(address + path, init)).status;
  };
  return {
    form: (address: string, password: string, ip: string) =>
      send(address, "/_serve/auth", ip, { "Content-Type": "application/x-www-form-urlencoded" }, new URLSearchParams({ password }).toString()),
    basic: (address: string, password: string, ip: string) =>
      send(address, address.startsWith("http") ? "/" : "", ip, { Authorization: `Basic ${btoa(`viewer:${password}`)}` }),
  };
}

test.each(["form", "basic"] as const)("one client has one count for all addresses, by %s", async (how) => {
  const site = await setup();
  const wrong: number[] = [];
  for (let i = 0; i < RATE_LIMIT_PER_IP; i++) wrong.push(await site[how](addressOf(i), `guess-${i}`, "192.0.2.7"));
  expect(wrong).not.toContain(429);
  for (const address of ADDRESSES) {
    expect(await site.form(address, RIGHT, "192.0.2.7")).toBe(429);
    expect(await site.basic(address, RIGHT, "192.0.2.7")).toBe(429);
    expect(await site.form(address, RIGHT, "192.0.2.8")).toBe(303);
    expect(await site.basic(address, RIGHT, "192.0.2.8")).toBeLessThan(400);
  }
});

test("all clients have one count for all addresses", async () => {
  const site = await setup();
  let checked = 0;
  for (let i = 0; i < ATTEMPTS_PER_ASSET + ADDRESSES.length; i++) {
    if (await site.form(addressOf(i), `guess-${i}`, `198.51.${i >> 8}.${i & 255}`) !== 429) checked++;
  }
  expect(checked).toBe(ATTEMPTS_PER_ASSET);
  for (const address of ADDRESSES) expect(await site.form(address, RIGHT, "203.0.113.9")).toBe(429);
});
